import { SearchPatService } from "../pat/serchPat.service";
import { Op } from "sequelize";
import db from "../../models/eyes-donation";
import dbPPK from "../../models/ppkhosp";
import { DateHelper } from "../pat/helpers/date.helper";
import { CompletenessHelper } from "../../utils/completeness.helper";

export class DonationIndexService {
    // Circuit breaker: หากฐาน HIS (dbPPK) เชื่อมต่อไม่ได้ ให้ข้ามการยิงซ้ำชั่วคราว 60 วินาที เพื่อไม่ให้หน้าเว็บค้างรอ timeout
    private static ppkUnavailableUntil = 0;

    private static isPpkTemporarilySkipped(): boolean {
        return Date.now() < this.ppkUnavailableUntil;
    }

    private static markPpkUnavailable(err: any, context: string) {
        this.ppkUnavailableUntil = Date.now() + 60_000;
        console.warn(`[DonationIndexService] dbPPK unavailable (${context}), skipping HIS lookup for 60s:`, err?.message || err);
    }

    private static withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`dbPPK query timeout after ${ms}ms`)), ms);
            promise.then(
                (val) => {
                    clearTimeout(timer);
                    resolve(val);
                },
                (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            );
        });
    }

    static async index(query: any) {
        const { search } = query;
        const limit = Number(query.limit) || 10;
        const page = Number(query.page) || 1;
        const offset = (page - 1) * limit;

        let matchedHnsFromPat: string[] = [];
        if (search) {
            const trimmedSearch = String(search).trim();
            const searchParts = trimmedSearch.split(/\s+/);

            const patWhereConditions: any[] = [
                { hn: { [Op.like]: `%${trimmedSearch}%` } },
                { firstname: { [Op.like]: `%${trimmedSearch}%` } },
                { lastname: { [Op.like]: `%${trimmedSearch}%` } },
                { citizencardno: { [Op.like]: `%${trimmedSearch}%` } },
            ];

            if (searchParts.length > 1) {
                patWhereConditions.push({
                    [Op.and]: [
                        { firstname: { [Op.like]: `%${searchParts[0]}%` } },
                        { lastname: { [Op.like]: `%${searchParts[1]}%` } },
                    ],
                });
            }

            if (!this.isPpkTemporarilySkipped()) {
                try {
                    const matchingPats = await this.withTimeout<any[]>(
                        dbPPK.Pat.findAll({
                            where: {
                                [Op.or]: patWhereConditions,
                            },
                            attributes: ["hn"],
                            raw: true,
                        }),
                        2500
                    );

                    matchedHnsFromPat = matchingPats.map((p: any) => String(p.hn));
                } catch (ppkSearchErr: any) {
                    this.markPpkUnavailable(ppkSearchErr, "search");
                }
            }
        }

        const where: any = {};

        // if (braincardiac) where.braincardiac = braincardiac;
        // if (potential) where.potential = potential;
        // if (chkpotential) where.chkpotential = chkpotential;
        // if (geteye) where.geteye = geteye;

        // if (startDate && endDate) {
        //   where.createdAt = {
        //     [Op.between]: [new Date(`${startDate} 00:00:00`), new Date(`${endDate} 23:59:59`)],
        //   };
        // } else if (startDate) {
        //   where.createdAt = {
        //     [Op.gte]: new Date(`${startDate} 00:00:00`),
        //   };
        // } else if (endDate) {
        //   where.createdAt = {
        //     [Op.lte]: new Date(`${endDate} 23:59:59`),
        //   };
        // }

        if (search) {
            const trimmedSearch = String(search).trim();
            const searchConditions: any[] = [
                { hn: { [Op.like]: `%${trimmedSearch}%` } },
                { fullname: { [Op.like]: `%${trimmedSearch}%` } },
                { cid: { [Op.like]: `%${trimmedSearch}%` } },
                { firststaff: { [Op.like]: `%${trimmedSearch}%` } },
                { negotiate_staff: { [Op.like]: `%${trimmedSearch}%` } },
                { geteye_staff: { [Op.like]: `%${trimmedSearch}%` } },
            ];

            if (matchedHnsFromPat.length > 0) {
                searchConditions.push({ hn: matchedHnsFromPat });
            }

            where[Op.or] = searchConditions;
        }

        // 1. ดึงข้อมูลจากฐานข้อมูล donor_cases
        const { count: total, rows: dataForm } = await db.DonorCase.findAndCountAll({
            where,
            limit,
            offset,
            order: [["createdAt", "DESC"]],
        });

        // ถ้าไม่มีข้อมูล ให้ return array ว่าง
        if (dataForm.length === 0) {
            return {
                data: [],
                pagination: {
                    total: 0,
                    page,
                    limit,
                    offset,
                },
            };
        }

        // ดึงเฉพาะ hn ของเคสที่ยังขาดข้อมูลผู้ป่วย (fullname / cid / deathtext / icd10) เพื่อไปหาเพิ่มจาก PPK
        const missingHisHns = Array.from(
            new Set(
                dataForm
                    .map((item: any) => (item.toJSON ? item.toJSON() : item))
                    .filter((raw: any) => !raw.fullname || !raw.cid || !raw.deathtext || !raw.icd10)
                    .map((raw: any) => raw.hn)
                    .filter(Boolean)
            )
        );

        // 2. ดึงข้อมูลผู้ป่วยและข้อมูลการเสียชีวิตจาก PPK เฉพาะเคสที่ยังขาดข้อมูล (พร้อม timeout 2.5s และ fallback หาก HIS เชื่อมต่อไม่ได้)
        let patDeadRecords: any[] = [];
        let patRecords: any[] = [];

        if (missingHisHns.length > 0 && !this.isPpkTemporarilySkipped()) {
            try {
                [patDeadRecords, patRecords] = await this.withTimeout(
                    Promise.all([
                        dbPPK.PatDead.findAll({
                            where: { hn: missingHisHns },
                            include: [
                                {
                                    model: dbPPK.Pat,
                                    as: "patient",
                                    required: false,
                                },
                                {
                                    model: dbPPK.PatAdmit,
                                    as: "admission",
                                    required: false,
                                    attributes: ["an", "dischargedate"],
                                },
                            ],
                            raw: true,
                            nest: true,
                        }),
                        dbPPK.Pat.findAll({
                            where: { hn: missingHisHns },
                            attributes: [
                                "hn",
                                "prename",
                                "firstname",
                                "lastname",
                                "citizencardno",
                            ],
                            raw: true,
                        }),
                    ]),
                    2500
                );
            } catch (ppkErr: any) {
                this.markPpkUnavailable(ppkErr, "index");
            }
        }

        // 3. นำ dataForm มา loop เพื่อประกอบข้อมูลกับ HIS ให้ครบถ้วน
        const result = dataForm.map((form: any) => {
            const rawForm = form.toJSON ? form.toJSON() : form;
            const deadInfo: any = patDeadRecords.find((pd: any) => String(pd.hn) === String(rawForm.hn)) || {};
            const patientInfo: any = deadInfo.patient || patRecords.find((p: any) => String(p.hn) === String(rawForm.hn)) || {};

            const hisFullname = patientInfo.firstname
                ? `${patientInfo.prename || ''}${patientInfo.firstname} ${patientInfo.lastname || ''}`.trim()
                : null;
            const fullname = rawForm.fullname || hisFullname || "ไม่พบข้อมูลชื่อ";

            const missingFields = CompletenessHelper.getMissingFields(rawForm);
            const isComplete = rawForm.is_complete !== undefined && rawForm.is_complete !== null && Number(rawForm.is_complete) === 1
                ? 1
                : (missingFields.length === 0 ? 1 : 0);

            return {
                ...rawForm,
                hn: rawForm.hn || null,
                fullname,
                cid: rawForm.cid || patientInfo.citizencardno || null,
                deathtext: rawForm.deathtext || deadInfo.diagdetail || null,
                icd10: rawForm.icd10 || deadInfo.icdcode || null,
                is_complete: isComplete,
                missing_fields: missingFields,
            };
        });

        return {
            data: result,
            pagination: {
                total,
                page,
                limit,
                offset,
            },
        };
    }

    static async getById(id: number) {
        const caseData = await db.DonorCase.findByPk(id);
        if (!caseData) {
            throw new Error("Data not found");
        }
        const rawCase = caseData.toJSON ? caseData.toJSON() : caseData;
        const { createdAt, updatedAt, ...cleanCase } = rawCase;

        let patientInfo: any = {};
        try {
            const patResults = await SearchPatService.searchPat(cleanCase.hn);
            if (patResults && patResults.length > 0) {
                patientInfo = patResults[0];
            }
        } catch (e) {
            // fallback
        }

        const missingFields = CompletenessHelper.getMissingFields(cleanCase);
        const isComplete = cleanCase.is_complete !== undefined && cleanCase.is_complete !== null && Number(cleanCase.is_complete) === 1
            ? 1
            : (missingFields.length === 0 ? 1 : 0);

        return {
            ...cleanCase,
            fullname: cleanCase.fullname || patientInfo.fullname || null,
            cid: cleanCase.cid || patientInfo.cid || null,
            deathtext: cleanCase.deathtext || patientInfo.deathtext || null,
            icd10: cleanCase.icd10 || patientInfo.icd10 || null,
            is_complete: isComplete,
            missing_fields: missingFields,
        };
    }
    static async getStatistics(query?: { startDate?: string; endDate?: string; year?: number | string; month?: number | string; months?: number | string }) {
        const selectedYear = query?.year && query.year !== "all" ? parseInt(String(query.year), 10) : undefined;
        const selectedMonth = query?.month && query.month !== "all" ? parseInt(String(query.month), 10) : undefined;

        const rawStart =
            typeof query?.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(query.startDate.trim())
                ? query.startDate.trim()
                : undefined;
        const rawEnd =
            typeof query?.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(query.endDate.trim())
                ? query.endDate.trim()
                : undefined;

        let startDateStr = rawStart || rawEnd;
        let endDateStr = rawEnd || rawStart;
        if (startDateStr && endDateStr && startDateStr > endDateStr) {
            const tmp = startDateStr;
            startDateStr = endDateStr;
            endDateStr = tmp;
        }

        const allCases = await db.DonorCase.findAll({
            order: [
                ["fristtime", "ASC"],
                ["createdAt", "ASC"],
            ],
        });

        const pad2 = (n: number) => String(n).padStart(2, "0");

        // ฟังก์ชันช่วยแตกปี-เดือน-วัน จากเคส (ดูตาม fristtime เป็นหลัก หากไม่มีให้ดู createdAt)
        const getCaseDateParts = (c: any): { year: number; month: number; day: number; dateStr: string; ymKey: string } | null => {
            const raw = c.fristtime || c.createdAt;
            if (!raw) return null;

            if (typeof raw === "string" && !raw.endsWith("Z")) {
                const match = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
                if (match) {
                    const y = parseInt(match[1], 10);
                    const m = parseInt(match[2], 10);
                    const d = parseInt(match[3], 10);
                    if (y && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
                        const mStr = pad2(m);
                        const dStr = pad2(d);
                        return {
                            year: y,
                            month: m,
                            day: d,
                            dateStr: `${y}-${mStr}-${dStr}`,
                            ymKey: `${y}-${mStr}`,
                        };
                    }
                }
            }

            const d = new Date(raw);
            if (isNaN(d.getTime())) return null;
            const y = d.getFullYear();
            const m = d.getMonth() + 1;
            const day = d.getDate();
            const mStr = pad2(m);
            const dStr = pad2(day);
            return {
                year: y,
                month: m,
                day,
                dateStr: `${y}-${mStr}-${dStr}`,
                ymKey: `${y}-${mStr}`,
            };
        };

        // กรองเคสสำหรับ Summary, Funnel และ Breakdown ตามช่วงวันที่ หรือ ปี/เดือนที่เลือก
        let targetCases = allCases;
        if (startDateStr && endDateStr) {
            targetCases = targetCases.filter((c: any) => {
                const parts = getCaseDateParts(c);
                return parts ? parts.dateStr >= startDateStr! && parts.dateStr <= endDateStr! : false;
            });
        } else {
            if (selectedYear) {
                targetCases = targetCases.filter((c: any) => {
                    const parts = getCaseDateParts(c);
                    return parts ? parts.year === selectedYear : false;
                });
            }
            if (selectedMonth) {
                targetCases = targetCases.filter((c: any) => {
                    const parts = getCaseDateParts(c);
                    return parts ? parts.month === selectedMonth : false;
                });
            }
        }

        // Helper functions รองรับทั้ง options.id จาก seeder และ options.value ปกติ
        const isPotential = (c: any) => c.potential === 1 || c.potential === 3; // 3 คือ Yes
        const isEvaluated = (c: any) => c.chkpotential === 1 || c.chkpotential === 5; // 5 คือ Evaluated
        const isWardToTc = (c: any) => c.wardtotc === 1 || c.wardtotc === 7; // 7 คือ แจ้ง TC แล้ว
        const isNegotiateSucc = (c: any) => c.negotiate_succ === 1 || c.negotiate_succ === 11; // 11 คือ สำเร็จ
        const isNegotiateFail = (c: any) => c.negotiate_succ === 2 || c.negotiate_succ === 12; // 12 คือ ไม่สำเร็จ
        const isNegotiated = (c: any) => c.negotiate === 1 || c.negotiate === 9 || isNegotiateSucc(c) || isNegotiateFail(c); // เจรจาแล้ว หรือมีผลการเจรจา
        const isGetEyeSucc = (c: any) => c.geteye === 1 || c.geteye === 13; // 13 คือ จัดเก็บได้
        const isGetEyeFail = (c: any) => c.geteye === 2 || c.geteye === 14; // 14 คือ จัดเก็บไม่ได้
        const getEyeCount = (c: any) => {
            if (c.eyetotal === 16 || c.eyetotal === 1) return 1;
            if (c.eyetotal === 17 || c.eyetotal === 2) return 2;
            if (c.eyetotal === 15 || c.eyetotal === 0) return 0;
            return 0;
        };

        const totalCases = targetCases.length;
        const potentialCases = targetCases.filter(isPotential).length;
        const evaluatedCases = targetCases.filter(isEvaluated).length;
        const wardNotifiedCases = targetCases.filter(isWardToTc).length;
        const negotiatedCases = targetCases.filter(isNegotiated).length;
        const negotiateSucc = targetCases.filter(isNegotiateSucc).length;
        const negotiateFail = targetCases.filter(isNegotiateFail).length;
        const negotiateNotYet = targetCases.filter((c: any) => c.negotiate_succ === null).length;
        const getEyeSucc = targetCases.filter((c: any) => isNegotiateSucc(c) && isGetEyeSucc(c)).length;
        const getEyeFail = targetCases.filter(isGetEyeFail).length;

        const totalEyes = targetCases.reduce((sum: number, c: any) => sum + getEyeCount(c), 0);
        const totalDonors = targetCases.filter((c: any) => getEyeCount(c) > 0).length;

        // 1. สรุปภาพรวม & อัตราความสำเร็จ (%) สำหรับ 4 การ์ดบน
        const summary = {
            total_cases: totalCases,
            potential_cases: potentialCases,
            potential_rate: totalCases > 0 ? Number(((potentialCases / totalCases) * 100).toFixed(1)) : 0,
            consented_cases: negotiateSucc,
            consented_rate: negotiatedCases > 0 ? Number(((negotiateSucc / negotiatedCases) * 100).toFixed(1)) : 0,
            negotiated_cases: negotiatedCases,
            total_eyes_collected: totalEyes, // ตัวเลขช่อง "0 ดวงตา"
            total_donors: totalDonors,       // ตัวเลขช่อง "0 ผู้บริจาค"
            negotiate_success_rate: negotiatedCases > 0 ? Number(((negotiateSucc / negotiatedCases) * 100).toFixed(1)) : 0,
            procurement_success_rate: negotiateSucc > 0 ? Number(Math.min(100, (getEyeSucc / negotiateSucc) * 100).toFixed(1)) : 0,
        };

        // 2. ลำดับขั้นตอน (Funnel Stage)
        const funnel = {
            total_cases: totalCases,
            potential_cases: potentialCases,
            evaluated_cases: evaluatedCases,
            ward_notified: wardNotifiedCases,
            negotiated: negotiatedCases,
            negotiate_success: negotiateSucc,
            geteye_success: getEyeSucc,
        };

        // 3. สัดส่วนและประเภท (Distribution สำหรับ Donut Charts)
        const breakdown = {
            death_type: {
                brain_death: targetCases.filter((c: any) => c.braincardiac === 1).length,
                cardiac_death: targetCases.filter((c: any) => c.braincardiac === 2).length,
            },
            negotiate_status: {
                success: negotiateSucc,
                failed: negotiateFail,
                not_yet: negotiateNotYet,
            },
            geteye_status: {
                success: getEyeSucc,
                failed: getEyeFail,
            },
            eyes_yield: {
                two_eyes: targetCases.filter((c: any) => getEyeCount(c) === 2).length,
                one_eye: targetCases.filter((c: any) => getEyeCount(c) === 1).length,
                zero_eye: targetCases.filter((c: any) => getEyeCount(c) === 0).length,
            },
        };
        // 4. แนวโน้มรายเดือนและรายวัน (รองรับทั้งโหมดรายปี 12 เดือน, รายเดือนแบบรายวัน 1-31, และช่วงวันที่กำหนดเอง)
        const thaiMonths = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
        const thaiFullMonths = [
            "มกราคม",
            "กุมภาพันธ์",
            "มีนาคม",
            "เมษายน",
            "พฤษภาคม",
            "มิถุนายน",
            "กรกฎาคม",
            "สิงหาคม",
            "กันยายน",
            "ตุลาคม",
            "พฤศจิกายน",
            "ธันวาคม",
        ];

        const now = new Date();
        const currentYear = now.getFullYear();
        const yearsSet = new Set<number>([currentYear]);

        // รวบรวมปีทั้งหมดจากเคส เพื่อให้มีโครงเดือนครบทุกปีที่มีข้อมูล
        allCases.forEach((c: any) => {
            const parts = getCaseDateParts(c);
            if (parts) {
                yearsSet.add(parts.year);
            }
        });

        const sortedYears = Array.from(yearsSet).sort((a, b) => b - a);

        const monthlyMap = new Map<string, {
            month: string;
            year: number;
            month_num: number;
            label: string;
            month_name: string;
            cases: number;
            screened: number;
            total_cases: number;
            consented: number;
            negotiate_succ: number;
            eyes_collected: number;
            donors: number;
        }>();

        // สร้างโครงให้ครบทั้ง 12 เดือน (ม.ค. - ธ.ค.) สำหรับทุกปี
        sortedYears.forEach((year) => {
            for (let m = 1; m <= 12; m++) {
                const monthStr = pad2(m);
                const key = `${year}-${monthStr}`;
                const label = thaiMonths[m - 1];
                monthlyMap.set(key, {
                    month: key,
                    year,
                    month_num: m,
                    label,
                    month_name: label,
                    cases: 0,
                    screened: 0,
                    total_cases: 0,
                    consented: 0,
                    negotiate_succ: 0,
                    eyes_collected: 0,
                    donors: 0,
                });
            }
        });

        allCases.forEach((c: any) => {
            const parts = getCaseDateParts(c);
            if (!parts) return;

            let item = monthlyMap.get(parts.ymKey);
            if (!item) {
                const monthStr = pad2(parts.month);
                const label = thaiMonths[parts.month - 1] || monthStr;
                item = {
                    month: parts.ymKey,
                    year: parts.year,
                    month_num: parts.month,
                    label,
                    month_name: label,
                    cases: 0,
                    screened: 0,
                    total_cases: 0,
                    consented: 0,
                    negotiate_succ: 0,
                    eyes_collected: 0,
                    donors: 0,
                };
                monthlyMap.set(parts.ymKey, item);
            }

            const eyeCount = getEyeCount(c);
            item.cases += 1;
            item.screened += 1;
            item.total_cases += 1;
            if (isNegotiateSucc(c)) {
                item.consented += 1;
                item.negotiate_succ += 1;
            }
            item.eyes_collected += eyeCount;
            if (eyeCount > 0) {
                item.donors += 1;
            }
        });

        const allTrends = Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month));
        const activeYear = selectedYear || currentYear;
        const yearTrends = allTrends.filter((m) => m.year === activeYear);
        const monthly_trends = yearTrends.length > 0 ? yearTrends : allTrends;

        // สร้าง trend_series แบบยืดหยุ่นตามโหมดที่เลือก (รายวัน / รายเดือน)
        interface TrendBucket {
            key: string;
            label: string;
            full_label: string;
            cases: number;
            consented: number;
            eyes_collected: number;
            donors: number;
        }

        let trend_granularity: "day" | "month" = "month";
        const trendBucketMap = new Map<string, TrendBucket>();

        if (startDateStr && endDateStr) {
            const [sy, sm, sd] = startDateStr.split("-").map(Number);
            const [ey, em, ed] = endDateStr.split("-").map(Number);
            const startUtc = Date.UTC(sy, sm - 1, sd);
            const endUtc = Date.UTC(ey, em - 1, ed);
            const diffDays = Math.max(1, Math.round((endUtc - startUtc) / 86400000) + 1);

            if (diffDays <= 62) {
                trend_granularity = "day";
                const sameYear = sy === ey;
                for (let t = startUtc; t <= endUtc; t += 86400000) {
                    const dt = new Date(t);
                    const y = dt.getUTCFullYear();
                    const m = dt.getUTCMonth() + 1;
                    const d = dt.getUTCDate();
                    const key = `${y}-${pad2(m)}-${pad2(d)}`;
                    const shortYear = String(y + 543).slice(-2);
                    const label = sameYear
                        ? `${d} ${thaiMonths[m - 1]}`
                        : `${d} ${thaiMonths[m - 1]} ${shortYear}`;
                    const full_label = `วันที่ ${d} ${thaiFullMonths[m - 1]} พ.ศ. ${y + 543}`;
                    trendBucketMap.set(key, {
                        key,
                        label,
                        full_label,
                        cases: 0,
                        consented: 0,
                        eyes_collected: 0,
                        donors: 0,
                    });
                }

                targetCases.forEach((c: any) => {
                    const parts = getCaseDateParts(c);
                    if (!parts) return;
                    const bucket = trendBucketMap.get(parts.dateStr);
                    if (!bucket) return;
                    const eyeCount = getEyeCount(c);
                    bucket.cases += 1;
                    if (isNegotiateSucc(c)) bucket.consented += 1;
                    bucket.eyes_collected += eyeCount;
                    if (eyeCount > 0) bucket.donors += 1;
                });
            } else {
                trend_granularity = "month";
                const sameYear = sy === ey;
                let curY = sy;
                let curM = sm;
                while (curY < ey || (curY === ey && curM <= em)) {
                    const key = `${curY}-${pad2(curM)}`;
                    const shortYear = String(curY + 543).slice(-2);
                    const label = sameYear
                        ? thaiMonths[curM - 1]
                        : `${thaiMonths[curM - 1]} ${shortYear}`;
                    const full_label = `${thaiFullMonths[curM - 1]} พ.ศ. ${curY + 543}`;
                    trendBucketMap.set(key, {
                        key,
                        label,
                        full_label,
                        cases: 0,
                        consented: 0,
                        eyes_collected: 0,
                        donors: 0,
                    });
                    curM += 1;
                    if (curM > 12) {
                        curM = 1;
                        curY += 1;
                    }
                }

                targetCases.forEach((c: any) => {
                    const parts = getCaseDateParts(c);
                    if (!parts) return;
                    const bucket = trendBucketMap.get(parts.ymKey);
                    if (!bucket) return;
                    const eyeCount = getEyeCount(c);
                    bucket.cases += 1;
                    if (isNegotiateSucc(c)) bucket.consented += 1;
                    bucket.eyes_collected += eyeCount;
                    if (eyeCount > 0) bucket.donors += 1;
                });
            }
        } else if (selectedMonth && selectedMonth >= 1 && selectedMonth <= 12) {
            trend_granularity = "day";
            const daysInMonth = new Date(activeYear, selectedMonth, 0).getDate();
            for (let d = 1; d <= daysInMonth; d++) {
                const key = `${activeYear}-${pad2(selectedMonth)}-${pad2(d)}`;
                trendBucketMap.set(key, {
                    key,
                    label: `${d}`,
                    full_label: `วันที่ ${d} ${thaiFullMonths[selectedMonth - 1]} พ.ศ. ${activeYear + 543}`,
                    cases: 0,
                    consented: 0,
                    eyes_collected: 0,
                    donors: 0,
                });
            }

            targetCases.forEach((c: any) => {
                const parts = getCaseDateParts(c);
                if (!parts) return;
                const bucket = trendBucketMap.get(parts.dateStr);
                if (!bucket) return;
                const eyeCount = getEyeCount(c);
                bucket.cases += 1;
                if (isNegotiateSucc(c)) bucket.consented += 1;
                bucket.eyes_collected += eyeCount;
                if (eyeCount > 0) bucket.donors += 1;
            });
        } else {
            trend_granularity = "month";
            for (let m = 1; m <= 12; m++) {
                const key = `${activeYear}-${pad2(m)}`;
                const fromMonthly = monthlyMap.get(key);
                trendBucketMap.set(key, {
                    key,
                    label: thaiMonths[m - 1],
                    full_label: `${thaiFullMonths[m - 1]} พ.ศ. ${activeYear + 543}`,
                    cases: fromMonthly?.cases ?? 0,
                    consented: fromMonthly?.consented ?? 0,
                    eyes_collected: fromMonthly?.eyes_collected ?? 0,
                    donors: fromMonthly?.donors ?? 0,
                });
            }
        }

        const trend_series = Array.from(trendBucketMap.values());

        // 5. สรุปเหตุผลที่ปฏิเสธ / จัดเก็บไม่ได้ (Top Reasons เพื่อการพัฒนาคุณภาพ CQI)
        const countReasons = (field: string) => {
            const counts: Record<string, number> = {};
            targetCases.forEach((c: any) => {
                const reason = c[field]?.trim();
                if (reason) {
                    counts[reason] = (counts[reason] || 0) + 1;
                }
            });
            return Object.entries(counts)
                .map(([reason, count]) => ({ reason, count }))
                .sort((a, b) => b.count - a.count)
                .slice(0, 5);
        };

        const top_reasons = {
            non_evaluated: countReasons("commentnonchk"),
            non_negotiated: countReasons("commentnonnego"),
            non_retrieved: countReasons("commentnoget"),
        };

        return {
            summary,
            funnel,
            breakdown,
            monthly_trend: monthly_trends,
            trend_series,
            trend_granularity,
            available_years: sortedYears,
            top_reasons,
        };
    }
}



