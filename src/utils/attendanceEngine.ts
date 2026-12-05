import * as XLSX from 'xlsx';
import {
  AttendanceRecord,
  AttendanceReviewAlertType,
  AttendanceRuleSettings,
  BiometricPunchLog,
  Employee,
  Shift,
} from '../types';
import { defaultAttendanceRuleSettings } from '../data/initialData';

export type RegularShiftNumber = 1 | 2 | 3;
export type ShiftNumberOrFriday = 1 | 2 | 3 | 'friday_1' | 'friday_2';

export interface CanonicalShiftSpec {
  id: string;
  shiftNumber: ShiftNumberOrFriday;
  name: string;
  type: 'morning' | 'evening' | 'night';
  startTime: string;
  endTime: string;
  workingHours: number;
  gracePeriodMinutes: number;
  crossesMidnight: boolean;
  isFriday: boolean;
}

export interface RawPunch {
  employeeCode: string;
  employeeName?: string;
  dateStr: string; // YYYY-MM-DD
  timeStr: string; // HH:MM
  dtMs: number; // UTC-consistent timestamp ms for chronological sorting/diff
  punchType: 'check_in' | 'check_out' | 'auto';
  sourceFile?: string;
  explicitCheckOutStr?: string;
  explicitCheckOutDateStr?: string;
}

export interface MonthlyEmployeeSummary {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  department: string;
  month: string;
  attendanceDays: number;
  totalDelayMinutes: number;
  totalEarlyLeaveMinutes: number;
  halfDaysCount: number;
  totalRegularOvertimeHours: number;
  totalFridayOvertimeHours: number;
  totalActualHours: number;
  reviewAlertsCount: number;
}

export interface PunchProcessingResult {
  updatedAttendance: AttendanceRecord[];
  newRecordsGenerated: AttendanceRecord[];
  newEmployeesCreated: Employee[];
  totalPunchesParsed: number;
  duplicatesRemovedCount: number;
  missingCheckoutsCount: number;
  missingCheckinsCount: number;
  reviewAlertsCount: number;
  updatedDates: string[];
}

export const ROTATION_SEQUENCE: RegularShiftNumber[] = [3, 2, 1]; // 3 -> 2 -> 1 -> 3

const ARABIC_DAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

// ============================================================================
// 1. PURE CALENDAR & DATE UTILITIES (UTC-SAFE, IMMUNE TO TIMEZONE/DST DRIFT)
// ============================================================================

export function parseDateParts(dateStr: string): { year: number; month: number; day: number } | null {
  if (!dateStr) return null;
  const m = String(dateStr).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export function formatDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function dateStrToUtcEpochDays(dateStr: string): number {
  const parts = parseDateParts(dateStr);
  if (!parts) return NaN;
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
}

export function utcEpochDaysToDateStr(epochDays: number): string {
  const d = new Date(epochDays * 86_400_000);
  return formatDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const epochDays = dateStrToUtcEpochDays(dateStr);
  if (isNaN(epochDays)) return dateStr;
  return utcEpochDaysToDateStr(epochDays + deltaDays);
}

export function getDayOfWeekIndex(dateStr: string): number {
  const parts = parseDateParts(dateStr);
  if (!parts) return -1;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay(); // 0=Sun..5=Fri..6=Sat
}

export function getArabicDayName(dateStr: string): string {
  const idx = getDayOfWeekIndex(dateStr);
  return idx >= 0 && idx <= 6 ? ARABIC_DAYS[idx] : '';
}

export function isFridayDate(dateStr: string): boolean {
  return getDayOfWeekIndex(dateStr) === 5;
}

/**
 * Week strictly starts on Saturday and ends on Friday.
 * Works accurately across month & year boundaries.
 */
export function getSaturdayWeekStart(dateStr: string): string {
  const dow = getDayOfWeekIndex(dateStr);
  if (dow < 0) return dateStr;
  const daysSinceSaturday = (dow + 1) % 7; // Sat(6)->0, Sun(0)->1, ..., Fri(5)->6
  return addDaysToDateStr(dateStr, -daysSinceSaturday);
}

export function getWeeksElapsed(anchorDateStr: string, targetDateStr: string): number {
  const anchorSat = getSaturdayWeekStart(anchorDateStr);
  const targetSat = getSaturdayWeekStart(targetDateStr);
  const d1 = dateStrToUtcEpochDays(anchorSat);
  const d2 = dateStrToUtcEpochDays(targetSat);
  if (isNaN(d1) || isNaN(d2)) return 0;
  return Math.round((d2 - d1) / 7);
}

export function timeToMinutes(timeStr: string): number {
  if (!timeStr || timeStr === '-') return NaN;
  const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return NaN;
  return h * 60 + min;
}

export function makeUtcTimestampMs(dateStr: string, timeStr: string): number {
  const dp = parseDateParts(dateStr);
  const mins = timeToMinutes(timeStr);
  if (!dp || isNaN(mins)) return NaN;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return Date.UTC(dp.year, dp.month - 1, dp.day, h, m, 0, 0);
}

export function circularMinuteDistance(m1: number, m2: number): number {
  const diff = Math.abs(m1 - m2);
  return Math.min(diff, 1440 - diff);
}

// ============================================================================
// 2. SHIFTS & WEEKLY ROTATION ENGINE
// ============================================================================

export function getMergedRules(customRules?: Partial<AttendanceRuleSettings>): AttendanceRuleSettings {
  return {
    ...defaultAttendanceRuleSettings,
    ...(customRules || {}),
  };
}

export function getCanonicalShiftSpecs(shifts: Shift[] = [], rules?: AttendanceRuleSettings): Record<ShiftNumberOrFriday, CanonicalShiftSpec> {
  const r = getMergedRules(rules);

  const findShift = (id: string, defaultStart: string, fallbackNameKeywords: string[], activeFriday?: boolean): Shift | undefined => {
    return (
      shifts.find((s) => s.id === id) ||
      shifts.find((s) => {
        const isFri = s.activeDays?.length === 1 && s.activeDays[0] === 'الجمعة';
        if (activeFriday !== undefined && isFri !== activeFriday) return false;
        return s.startTime === defaultStart || fallbackNameKeywords.some((k) => s.name?.includes(k));
      })
    );
  };

  const s1 = findShift('sh-1', '08:00', ['صباحية', 'الأولى', '1'], false);
  const s2 = findShift('sh-2', '16:00', ['التانية', 'الثانية', 'مسائية', '2'], false);
  const s3 = findShift('sh-3', '23:00', ['التالتة', 'الثالثة', 'ليلية', '3'], false);
  const f1 = findShift('sh-5', '08:00', ['جمعة صباحية', 'جمعة 1'], true);
  const f2 = findShift('sh-4', '20:00', ['جمعة مسائية', 'جمعة 2'], true);

  return {
    1: {
      id: s1?.id || 'sh-1',
      shiftNumber: 1,
      name: s1?.name || 'الوردية 1 (08:00 - 16:00)',
      type: 'morning',
      startTime: s1?.startTime || '08:00',
      endTime: s1?.endTime || '16:00',
      workingHours: s1?.workingHours || 8,
      gracePeriodMinutes: r.checkInGraceMinutes,
      crossesMidnight: false,
      isFriday: false,
    },
    2: {
      id: s2?.id || 'sh-2',
      shiftNumber: 2,
      name: s2?.name || 'الوردية 2 (16:00 - 23:00)',
      type: 'evening',
      startTime: s2?.startTime || '16:00',
      endTime: s2?.endTime || '23:00',
      workingHours: s2?.workingHours || 7,
      gracePeriodMinutes: r.checkInGraceMinutes,
      crossesMidnight: false,
      isFriday: false,
    },
    3: {
      id: s3?.id || 'sh-3',
      shiftNumber: 3,
      name: s3?.name || 'الوردية 3 (23:00 - 08:00)',
      type: 'night',
      startTime: s3?.startTime || '23:00',
      endTime: s3?.endTime || '08:00',
      workingHours: s3?.workingHours || 9,
      gracePeriodMinutes: r.checkInGraceMinutes,
      crossesMidnight: true,
      isFriday: false,
    },
    friday_1: {
      id: f1?.id || 'sh-5',
      shiftNumber: 'friday_1',
      name: f1?.name || 'وردية الجمعة 1 (08:00 - 20:00)',
      type: 'morning',
      startTime: f1?.startTime || '08:00',
      endTime: f1?.endTime || '20:00',
      workingHours: f1?.workingHours || 12,
      gracePeriodMinutes: r.checkInGraceMinutes,
      crossesMidnight: false,
      isFriday: true,
    },
    friday_2: {
      id: f2?.id || 'sh-4',
      shiftNumber: 'friday_2',
      name: f2?.name || 'وردية الجمعة 2 (20:00 - 08:00)',
      type: 'night',
      startTime: f2?.startTime || '20:00',
      endTime: f2?.endTime || '08:00',
      workingHours: f2?.workingHours || 12,
      gracePeriodMinutes: r.checkInGraceMinutes,
      crossesMidnight: true,
      isFriday: true,
    },
  };
}

/**
 * Rotate shift by `weeksDiff`: 3 -> 2 -> 1 -> 3
 */
export function rotateShiftNumber(anchorShift: RegularShiftNumber, weeksDiff: number): RegularShiftNumber {
  const startIdx = ROTATION_SEQUENCE.indexOf(anchorShift);
  const idx = startIdx >= 0 ? startIdx : 2;
  const targetIdx = (((idx + weeksDiff) % ROTATION_SEQUENCE.length) + ROTATION_SEQUENCE.length) % ROTATION_SEQUENCE.length;
  return ROTATION_SEQUENCE[targetIdx];
}

export function getExpectedWeeklyShiftForDate(
  employee: Employee | undefined,
  dateStr: string,
  specs: Record<ShiftNumberOrFriday, CanonicalShiftSpec>,
  weekSamplePunches?: RawPunch[]
): { shiftNumber: RegularShiftNumber; isInferred: boolean } {
  // 1. Explicit Anchor Week + Shift on employee profile
  if (employee?.anchorShiftNumber) {
    if (employee.rotationEnabled === false || !employee.anchorWeekStart) {
      return { shiftNumber: employee.anchorShiftNumber, isInferred: false };
    }
    const weeksDiff = getWeeksElapsed(employee.anchorWeekStart, dateStr);
    return {
      shiftNumber: rotateShiftNumber(employee.anchorShiftNumber, weeksDiff),
      isInferred: false,
    };
  }

  // 2. Infer from week punches (earliest non-Friday check-in or Friday shift hint)
  if (weekSamplePunches && weekSamplePunches.length > 0) {
    const nonFridayEntries = weekSamplePunches.filter(
      (p) => !isFridayDate(p.dateStr) && p.punchType !== 'check_out'
    );

    const votes: Record<RegularShiftNumber, number> = { 1: 0, 2: 0, 3: 0 };
    const candidates = nonFridayEntries.length > 0 ? nonFridayEntries : weekSamplePunches.filter((p) => !isFridayDate(p.dateStr));

    if (candidates.length > 0) {
      for (const p of candidates) {
        const mins = timeToMinutes(p.timeStr);
        if (isNaN(mins)) continue;
        // Skip morning exit punches from night shift if punchType is check_out
        if (p.punchType === 'check_out') continue;
        const d1 = circularMinuteDistance(mins, timeToMinutes(specs[1].startTime));
        const d2 = circularMinuteDistance(mins, timeToMinutes(specs[2].startTime));
        const d3 = circularMinuteDistance(mins, timeToMinutes(specs[3].startTime));
        if (d1 <= d2 && d1 <= d3) votes[1]++;
        else if (d2 <= d1 && d2 <= d3) votes[2]++;
        else votes[3]++;
      }
      const best = (Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] || '1') as unknown as RegularShiftNumber;
      const bestNum = Number(best) as RegularShiftNumber;
      if (votes[bestNum] > 0) {
        return { shiftNumber: bestNum, isInferred: true };
      }
    }

    // Fallback: infer from Friday punch if only Friday punches exist in that week
    const fridayPunch = weekSamplePunches.find((p) => isFridayDate(p.dateStr) && p.punchType !== 'check_out');
    if (fridayPunch) {
      const m = timeToMinutes(fridayPunch.timeStr);
      const df1 = circularMinuteDistance(m, timeToMinutes(specs.friday_1.startTime));
      const df2 = circularMinuteDistance(m, timeToMinutes(specs.friday_2.startTime));
      // Friday 2 -> Shift 1 worker; Friday 1 -> Shift 2 worker
      return { shiftNumber: df2 < df1 ? 1 : 2, isInferred: true };
    }
  }

  return { shiftNumber: 1, isInferred: true };
}

export function getAllowedFridayShifts(
  weeklyShiftNumber: RegularShiftNumber,
  rules: AttendanceRuleSettings
): { expected: ('friday_1' | 'friday_2')[]; reviewRequiredForShift3: boolean } {
  if (weeklyShiftNumber === 1) {
    return { expected: ['friday_2'], reviewRequiredForShift3: false };
  }
  if (weeklyShiftNumber === 2) {
    return { expected: ['friday_1'], reviewRequiredForShift3: false };
  }
  // Weekly shift 3
  switch (rules.shift3FridayRule) {
    case 'friday_1':
      return { expected: ['friday_1'], reviewRequiredForShift3: false };
    case 'friday_2':
      return { expected: ['friday_2'], reviewRequiredForShift3: false };
    case 'both_allowed':
      return { expected: ['friday_1', 'friday_2'], reviewRequiredForShift3: false };
    case 'review':
    default:
      return { expected: [], reviewRequiredForShift3: true };
  }
}

// ============================================================================
// 3. EMPLOYEE MATCHING UTILITY
// ============================================================================

export function matchEmployeeByCodeOrName(
  rawCode: string,
  extractedName: string | undefined,
  employees: Employee[]
): Employee | undefined {
  const cleanRaw = (rawCode || '').replace(/[\uFFFD\?]/g, '').trim();
  const numericRaw = cleanRaw.replace(/\D/g, '').replace(/^0+/, '');

  if (cleanRaw) {
    const exact = employees.find((e) => {
      if (!e) return false;
      const eCode = (e.employeeCode || '').replace(/[\uFFFD\?]/g, '').trim();
      const eId = (e.id || '').replace(/[\uFFFD\?]/g, '').trim();
      const eIqama = (e.iqamaOrIdNumber || '').replace(/[\uFFFD\?]/g, '').trim();
      return (
        eCode === cleanRaw ||
        eId === cleanRaw ||
        eId === `emp-${cleanRaw}` ||
        eId === `emp-dat-${cleanRaw}` ||
        eId === `emp-bio-${cleanRaw}` ||
        eIqama === cleanRaw ||
        (cleanRaw.replace(/^0+/, '') !== '' && eCode.replace(/^0+/, '') === cleanRaw.replace(/^0+/, ''))
      );
    });
    if (exact) return exact;

    if (numericRaw) {
      const numMatch = employees.find((e) => {
        const eCodeNum = (e.employeeCode || '').replace(/\D/g, '').replace(/^0+/, '');
        const eIdNum = (e.id || '').replace(/\D/g, '').replace(/^0+/, '');
        return eCodeNum === numericRaw || eIdNum === numericRaw;
      });
      if (numMatch) return numMatch;
    }
  }

  if (extractedName && extractedName.trim().length >= 2) {
    const targetName = extractedName.trim().toLowerCase();
    return employees.find((e) => e.name && e.name.trim().toLowerCase() === targetName);
  }

  return undefined;
}

// ============================================================================
// 4. MULTI-FORMAT FILE PARSER (CSV / XLS / XLSX / DAT / ABT / TXT)
// ============================================================================

function normalizeDateToken(raw: any): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return formatDateParts(raw.getFullYear(), raw.getMonth() + 1, raw.getDate());
  }
  if (typeof raw === 'number' && raw > 25000 && raw < 80000) {
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return formatDateParts(parsed.y, parsed.m, parsed.d);
    }
  }
  const s = String(raw).trim();
  const iso = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) {
    return formatDateParts(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  const dmy = s.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (dmy) {
    const p1 = Number(dmy[1]);
    const p2 = Number(dmy[2]);
    const y = Number(dmy[3]);
    // If p2 > 12 it's MM/DD/YYYY, else DD/MM/YYYY
    const day = p2 > 12 ? p2 : p1;
    const month = p2 > 12 ? p1 : p2;
    return formatDateParts(y, month, day);
  }
  return '';
}

function normalizeTimeToken(raw: any): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return `${String(raw.getHours()).padStart(2, '0')}:${String(raw.getMinutes()).padStart(2, '0')}`;
  }
  if (typeof raw === 'number') {
    if (raw >= 0 && raw < 1) {
      const totalMins = Math.round(raw * 24 * 60) % 1440;
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    if (raw > 25000 && raw < 80000) {
      const parsed = XLSX.SSF.parse_date_code(raw);
      if (parsed) {
        return `${String(parsed.H || 0).padStart(2, '0')}:${String(parsed.M || 0).padStart(2, '0')}`;
      }
    }
  }
  const s = String(raw).trim();
  const ampm = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM|ص|م)/i);
  if (ampm) {
    let h = Number(ampm[1]);
    const m = Number(ampm[2]);
    const marker = ampm[3].toUpperCase();
    if ((marker === 'PM' || marker === 'م') && h < 12) h += 12;
    if ((marker === 'AM' || marker === 'ص') && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const hm = s.match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }
  return '';
}

function detectFilePunchHint(fileName: string): 'check_in' | 'check_out' | 'auto' {
  const lower = (fileName || '').toLowerCase();
  if (/(\bout\b|_out|\bout\.|exit|checkout|check_out|خروج|انصراف)/.test(lower)) {
    return 'check_out';
  }
  if (/(\bin\b|_in|\bin\.|entry|checkin|check_in|دخول|حضور)/.test(lower)) {
    return 'check_in';
  }
  return 'auto';
}

function parsePunchTypeToken(val: any): 'check_in' | 'check_out' | null {
  if (val === null || val === undefined || val === '') return null;
  const s = String(val).trim().toLowerCase();
  if (s === '0' || s === 'in' || s === 'i' || s === 'c/in' || s === 'check_in' || s === 'checkin' || s.includes('دخول') || s.includes('حضور')) {
    return 'check_in';
  }
  if (s === '1' || s === 'out' || s === 'o' || s === 'c/out' || s === 'check_out' || s === 'checkout' || s.includes('خروج') || s.includes('انصراف')) {
    return 'check_out';
  }
  return null;
}

function decodeTextBuffer(buffer: ArrayBuffer): string {
  const stripBom = (s: string) => s.replace(/^\uFEFF/, '');
  try {
    const winDecoder = new TextDecoder('windows-1256');
    const winText = winDecoder.decode(buffer);
    if (/[\u0600-\u06FF]/.test(winText) && !winText.includes('\uFFFD')) {
      return stripBom(winText);
    }
    const utfText = new TextDecoder('utf-8').decode(buffer);
    if (!utfText.includes('\uFFFD')) return stripBom(utfText);
    return stripBom(winText);
  } catch {
    return stripBom(new TextDecoder('utf-8').decode(buffer));
  }
}

export function parseAttendanceBuffers(
  files: Array<{ name: string; buffer: ArrayBuffer }>,
  fallbackDate?: string
): RawPunch[] {
  const allPunches: RawPunch[] = [];

  for (const file of files) {
    const fileNameLower = file.name.toLowerCase();
    const fileHint = detectFilePunchHint(file.name);
    const isSpreadsheet = /\.(xls|xlsx|xlsm|xlsb)$/i.test(fileNameLower);

    if (isSpreadsheet) {
      try {
        const wb = XLSX.read(file.buffer, { type: 'array', cellDates: false });
        for (const sheetName of wb.SheetNames) {
          const ws = wb.Sheets[sheetName];
          const rows = XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, raw: true, defval: '' });
          if (!rows || rows.length === 0) continue;

          // Detect if first non-empty row is a header
          let headerIdx = -1;
          let colMap: Record<string, number> = {};
          for (let r = 0; r < Math.min(rows.length, 5); r++) {
            const row = rows[r];
            if (!Array.isArray(row)) continue;
            const joined = row.map((c) => String(c || '').trim().toLowerCase()).join('|');
            if (/(code|emp|id|name|date|time|in|out|كود|رقم|اسم|موظف|تاريخ|وقت|دخول|خروج|انصراف|بصم)/.test(joined)) {
              // Ensure it's not purely data (e.g. doesn't already have HH:MM timestamp)
              const hasTimeVal = row.some((c) => /^\d{1,2}:\d{2}/.test(String(c || '').trim()));
              if (!hasTimeVal) {
                headerIdx = r;
                row.forEach((cell, cIdx) => {
                  const h = String(cell || '').trim().toLowerCase();
                  if (!h) return;
                  if (colMap.code === undefined && /(code|emp.*id|user.*id|badge|pin|ac-no|كود|رقم الموظف|الرقم)/.test(h)) colMap.code = cIdx;
                  else if (colMap.name === undefined && /(name|employee|الاسم|اسم الموظف|الموظف)/.test(h)) colMap.name = cIdx;
                  else if (colMap.datetime === undefined && /(timestamp|date.*time|التاريخ والوقت|وقت البصمة)/.test(h)) colMap.datetime = cIdx;
                  else if (colMap.date === undefined && /(date|التاريخ|اليوم)/.test(h)) colMap.date = cIdx;
                  else if (colMap.checkIn === undefined && /(check.?in|entry|وقت الدخول|الدخول|حضور)/.test(h)) colMap.checkIn = cIdx;
                  else if (colMap.checkOut === undefined && /(check.?out|exit|وقت الخروج|الخروج|الانصراف)/.test(h)) colMap.checkOut = cIdx;
                  else if (colMap.time === undefined && /(time|الوقت|الساعة)/.test(h)) colMap.time = cIdx;
                  else if (colMap.type === undefined && /(type|state|status|punch|النوع|الحالة|الحركة)/.test(h)) colMap.type = cIdx;
                });
                break;
              }
            }
          }

          const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;

          for (let r = startRow; r < rows.length; r++) {
            const row = rows[r];
            if (!Array.isArray(row) || row.every((c) => c === '' || c === null || c === undefined)) continue;

            if (headerIdx >= 0 && Object.keys(colMap).length > 0) {
              const rawCode = colMap.code !== undefined ? String(row[colMap.code] ?? '').trim() : '';
              const rawName = colMap.name !== undefined ? String(row[colMap.name] ?? '').trim() : undefined;
              let dateStr = colMap.date !== undefined ? normalizeDateToken(row[colMap.date]) : '';
              if (!dateStr && colMap.datetime !== undefined) {
                dateStr = normalizeDateToken(row[colMap.datetime]);
              }
              if (!dateStr) dateStr = fallbackDate || '';

              const rowType = colMap.type !== undefined ? parsePunchTypeToken(row[colMap.type]) : null;
              const checkInStr = colMap.checkIn !== undefined ? normalizeTimeToken(row[colMap.checkIn]) : '';
              const checkOutStr = colMap.checkOut !== undefined ? normalizeTimeToken(row[colMap.checkOut]) : '';
              const singleTimeStr = colMap.time !== undefined
                ? normalizeTimeToken(row[colMap.time])
                : colMap.datetime !== undefined
                ? normalizeTimeToken(row[colMap.datetime])
                : colMap.date !== undefined
                ? normalizeTimeToken(row[colMap.date])
                : '';

              if (checkInStr && dateStr && rawCode) {
                const dtMs = makeUtcTimestampMs(dateStr, checkInStr);
                if (!isNaN(dtMs)) {
                  allPunches.push({
                    employeeCode: rawCode,
                    employeeName: rawName,
                    dateStr,
                    timeStr: checkInStr,
                    dtMs,
                    punchType: 'check_in',
                    sourceFile: file.name,
                  });
                }
              }
              if (checkOutStr && dateStr && rawCode) {
                const dtMs = makeUtcTimestampMs(dateStr, checkOutStr);
                if (!isNaN(dtMs)) {
                  allPunches.push({
                    employeeCode: rawCode,
                    employeeName: rawName,
                    dateStr,
                    timeStr: checkOutStr,
                    dtMs,
                    punchType: 'check_out',
                    sourceFile: file.name,
                  });
                }
              }
              if (!checkInStr && !checkOutStr && singleTimeStr && dateStr && rawCode) {
                const dtMs = makeUtcTimestampMs(dateStr, singleTimeStr);
                if (!isNaN(dtMs)) {
                  allPunches.push({
                    employeeCode: rawCode,
                    employeeName: rawName,
                    dateStr,
                    timeStr: singleTimeStr,
                    dtMs,
                    punchType: rowType || fileHint,
                    sourceFile: file.name,
                  });
                }
              }
            } else {
              // Headerless Excel / XLS scan
              const line = row.map((c) => {
                if (c instanceof Date || (typeof c === 'number' && c > 25000 && c < 80000)) {
                  const d = normalizeDateToken(c);
                  const t = normalizeTimeToken(c);
                  return [d, t].filter(Boolean).join(' ');
                }
                if (typeof c === 'number' && c > 0 && c < 1) {
                  return normalizeTimeToken(c);
                }
                return String(c ?? '').trim();
              }).filter(Boolean).join('\t');
              const parsed = parseSingleTextPunchLine(line, fileHint, file.name, fallbackDate);
              if (parsed) allPunches.push(parsed);
            }
          }
        }
        continue;
      } catch (err) {
        // Fallback to text parsing if .xls was actually tab-separated HTML/text (common in some HR devices!)
      }
    }

    // Parse CSV / DAT / ABT / TXT (or text-based XLS)
    const text = decodeTextBuffer(file.buffer);
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const parsed = parseSingleTextPunchLine(line, fileHint, file.name, fallbackDate);
      if (parsed) allPunches.push(parsed);
    }
  }

  return allPunches;
}

function parseSingleTextPunchLine(
  line: string,
  fileHint: 'check_in' | 'check_out' | 'auto',
  sourceFile: string,
  fallbackDate?: string
): RawPunch | null {
  const cleanLine = (line || '').replace(/[\t,;]+/g, ' ').trim();
  if (!cleanLine) return null;

  const parts = cleanLine.split(/\s+/);
  if (parts.length < 2) return null;

  // Skip obvious text header rows
  const firstLower = parts[0].toLowerCase();
  if (/(code|emp|user|id|كود|رقم|الاسم|name)/.test(firstLower) && isNaN(Number(parts[0]))) {
    return null;
  }

  const rawId = parts[0].replace(/[\uFFFD\?]/g, '').trim();
  if (!rawId) return null;

  let foundDate = '';
  let foundTime = '';
  let explicitType: 'check_in' | 'check_out' | null = null;
  const textTokens: string[] = [];

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (!foundDate) {
      const d = normalizeDateToken(p);
      if (d) {
        foundDate = d;
        continue;
      }
    }
    if (!foundTime) {
      const t = normalizeTimeToken(p);
      if (t) {
        foundTime = t;
        continue;
      }
    }
    // Check explicit punch type in remaining tokens (commonly after timestamp in ZKTeco/ABT files)
    if (foundTime && explicitType === null) {
      const pt = parsePunchTypeToken(p);
      if (pt) {
        explicitType = pt;
        continue;
      }
    }
    if (isNaN(Number(p)) && p.length > 1) {
      const cleanP = p.replace(/[\uFFFD\?]/g, '').trim();
      if (cleanP && !/^(am|pm|ص|م)$/i.test(cleanP)) {
        textTokens.push(cleanP);
      }
    }
  }

  if (!foundDate) foundDate = fallbackDate || '';
  if (!foundDate || !foundTime) return null;

  const dtMs = makeUtcTimestampMs(foundDate, foundTime);
  if (isNaN(dtMs)) return null;

  const rawExtracted = textTokens.join(' ').replace(/[\uFFFD\?]/g, '').trim();
  const hasLetters = /[\u0600-\u06FFa-zA-Z]/.test(rawExtracted);
  const extractedName = hasLetters && rawExtracted.length >= 2 ? rawExtracted : undefined;

  return {
    employeeCode: rawId,
    employeeName: extractedName,
    dateStr: foundDate,
    timeStr: foundTime,
    dtMs,
    punchType: fileHint !== 'auto' ? fileHint : (explicitType || 'auto'),
    sourceFile,
  };
}

// ============================================================================
// 5. CORE RECORD EVALUATION (DELAY, EARLY LEAVE, ACTUAL HOURS, HALF-DAY, OT)
// ============================================================================

function roundOvertimeMinutes(
  rawMinutes: number,
  unit: 1 | 15 | 30,
  direction: 'floor' | 'nearest'
): number {
  if (rawMinutes <= 0) return 0;
  if (unit <= 1) return rawMinutes;
  if (direction === 'nearest') {
    return Math.round(rawMinutes / unit) * unit;
  }
  return Math.floor(rawMinutes / unit) * unit;
}

export function evaluateAttendanceRecord(
  rec: AttendanceRecord,
  shifts: Shift[] = [],
  employees: Employee[] = [],
  customRules?: Partial<AttendanceRuleSettings>,
  allWeekPunches?: RawPunch[]
): AttendanceRecord {
  if (!rec) return rec;
  const rules = getMergedRules(customRules);
  const specs = getCanonicalShiftSpecs(shifts, rules);

  const matchedEmp =
    employees.find(
      (e) =>
        e.id === rec.employeeId ||
        (rec.employeeCode && e.employeeCode === rec.employeeCode) ||
        (e.employeeCode && rec.employeeId === `emp-dat-${e.employeeCode}`)
    ) || matchEmployeeByCodeOrName(rec.employeeCode || rec.employeeId, rec.employeeName, employees);

  const empCode = rec.employeeCode || matchedEmp?.employeeCode || rec.employeeId.replace(/^emp-(dat|bio)-/, '');
  const department = matchedEmp?.department || rec.department || 'عام';
  const dayNameAr = rec.date ? getArabicDayName(rec.date) : (rec.dayNameAr || '');
  const isFri = rec.date ? isFridayDate(rec.date) : false;

  const checkIn = rec.checkIn && rec.checkIn.trim() !== '' ? rec.checkIn.trim() : '-';
  const checkOut = rec.checkOut && rec.checkOut.trim() !== '' ? rec.checkOut.trim() : '-';

  // Determine expected weekly shift
  const weeklyInfo = rec.date
    ? getExpectedWeeklyShiftForDate(matchedEmp, rec.date, specs, allWeekPunches)
    : { shiftNumber: (1 as RegularShiftNumber), isInferred: false };

  // Determine assigned shift spec
  let assignedSpec: CanonicalShiftSpec = specs[weeklyInfo.shiftNumber];
  let unexpectedShiftAlert = false;
  let shift3FridayAlert = false;

  // If record already specifies a valid shiftNumber, validate it
  if (isFri) {
    const allowedFri = getAllowedFridayShifts(weeklyInfo.shiftNumber, rules);
    if (rec.shiftNumber === 'friday_1' || rec.shiftNumber === 'friday_2') {
      assignedSpec = specs[rec.shiftNumber];
    } else if (checkIn !== '-') {
      const inM = timeToMinutes(checkIn);
      const dF1 = circularMinuteDistance(inM, timeToMinutes(specs.friday_1.startTime));
      const dF2 = circularMinuteDistance(inM, timeToMinutes(specs.friday_2.startTime));
      assignedSpec = dF2 < dF1 ? specs.friday_2 : specs.friday_1;
    } else if (checkOut !== '-') {
      const outM = timeToMinutes(checkOut);
      const dF1Out = circularMinuteDistance(outM, timeToMinutes(specs.friday_1.endTime));
      const dF2Out = circularMinuteDistance(outM, timeToMinutes(specs.friday_2.endTime));
      assignedSpec = dF2Out < dF1Out ? specs.friday_2 : specs.friday_1;
    } else if (allowedFri.expected.length > 0) {
      assignedSpec = specs[allowedFri.expected[0]];
    } else {
      assignedSpec = specs.friday_1;
    }

    if (allowedFri.reviewRequiredForShift3) {
      shift3FridayAlert = true;
    } else if (
      allowedFri.expected.length > 0 &&
      !allowedFri.expected.includes(assignedSpec.shiftNumber as 'friday_1' | 'friday_2')
    ) {
      unexpectedShiftAlert = true;
    }
  } else {
    // Regular day (Sat - Thu)
    if (rec.shiftNumber === 1 || rec.shiftNumber === 2 || rec.shiftNumber === 3) {
      assignedSpec = specs[rec.shiftNumber];
    } else if (rec.shiftName) {
      const matchedByName = Object.values(specs).find(
        (sp) => !sp.isFriday && (sp.name === rec.shiftName || sp.id === rec.shiftName)
      );
      if (matchedByName) {
        assignedSpec = matchedByName;
      }
    }

    // If checkIn exists and differs wildly from assigned regular shift, detect actual shift
    if (checkIn !== '-' && !rec.shiftNumber) {
      const inM = timeToMinutes(checkIn);
      const expStart = timeToMinutes(assignedSpec.startTime);
      const distToExpected = circularMinuteDistance(inM, expStart);
      if (distToExpected > 180) {
        // Closer to another regular shift
        const regularSpecs = [specs[1], specs[2], specs[3]];
        let best = assignedSpec;
        let bestDist = distToExpected;
        for (const sp of regularSpecs) {
          const d = circularMinuteDistance(inM, timeToMinutes(sp.startTime));
          if (d < bestDist) {
            bestDist = d;
            best = sp;
          }
        }
        if (best.shiftNumber !== assignedSpec.shiftNumber) {
          assignedSpec = best;
          if (!weeklyInfo.isInferred) {
            unexpectedShiftAlert = true;
          }
        }
      }
    } else if (
      rec.shiftNumber &&
      (rec.shiftNumber === 1 || rec.shiftNumber === 2 || rec.shiftNumber === 3) &&
      !weeklyInfo.isInferred &&
      rec.shiftNumber !== weeklyInfo.shiftNumber
    ) {
      unexpectedShiftAlert = true;
    }
  }

  const alertSet = new Set<AttendanceReviewAlertType>(rec.reviewAlertTypes || []);
  const noteParts: string[] = [];

  if (weeklyInfo.isInferred || rec.isInferredShift) {
    alertSet.add('inferred_shift');
    noteParts.push('وردية مستنتجة (تحتاج مراجعة)');
  }
  if (rec.hasDuplicatePunches) {
    alertSet.add('duplicate_punches');
    noteParts.push(`تكرار بصمات (${rec.duplicatePunchesCount || 1} حركة مكررة خلال ${rules.duplicatePunchMinutes} د)`);
  }
  if (shift3FridayAlert) {
    alertSet.add('shift3_friday');
    noteParts.push('موظف وردية 3 يعمل يوم الجمعة (مراجعة يدوية)');
  }
  if (unexpectedShiftAlert) {
    alertSet.add('unexpected_shift');
    noteParts.push(`موظف في وردية غير متوقعة (المتوقع أسبوعياً: وردية ${weeklyInfo.shiftNumber})`);
  }

  const isManualLeaveOrAbsent =
    rec.status === 'absent' ||
    rec.status === 'leave' ||
    rec.status === 'annual_leave' ||
    rec.status === 'casual_leave' ||
    rec.status === 'sick_leave' ||
    rec.status === 'work_injury' ||
    rec.status === 'mission';

  const hasMissingIn = checkIn === '-';
  const hasMissingOut = checkOut === '-';

  if (hasMissingIn || hasMissingOut) {
    if (hasMissingIn && !isManualLeaveOrAbsent) {
      alertSet.add('missing_checkin');
      noteParts.push('خروج بدون دخول - يحتاج مراجعة');
    }
    if (hasMissingOut && !isManualLeaveOrAbsent) {
      alertSet.add('missing_checkout');
      noteParts.push('دخول بدون خروج - يحتاج مراجعة');
    }

    const finalStatus = isManualLeaveOrAbsent ? rec.status : 'missing_punch';
    const alertsArr = Array.from(alertSet);

    return {
      ...rec,
      employeeCode: empCode,
      department,
      dayNameAr,
      checkIn,
      checkOut,
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      actualHours: 0,
      overtimeHours: 0,
      fridayOvertimeHours: 0,
      pendingOvertimeHours: 0,
      halfDayDeduction: false,
      halfDayReason: undefined,
      status: finalStatus,
      shiftId: assignedSpec.id,
      shiftName: assignedSpec.name,
      shiftNumber: assignedSpec.shiftNumber,
      isFridayWork: isFri,
      isInferredShift: weeklyInfo.isInferred || rec.isInferredShift,
      needsReview: alertsArr.length > 0,
      reviewAlertTypes: alertsArr,
      reviewNotes: noteParts.join(' | ') || rec.reviewNotes,
    };
  }

  // Both checkIn and checkOut exist -> Full Timeline Math
  const inMins = timeToMinutes(checkIn);
  const outMins = timeToMinutes(checkOut);
  const shiftStartMins = timeToMinutes(assignedSpec.startTime);
  const shiftEndMins = timeToMinutes(assignedSpec.endTime);

  // Duration calculation
  let durationMins = outMins - inMins;
  if (rec.checkOutDate && rec.date && rec.checkOutDate > rec.date) {
    const dayDiff = dateStrToUtcEpochDays(rec.checkOutDate) - dateStrToUtcEpochDays(rec.date);
    // If checkIn itself occurred after midnight on a night shift (e.g. 00:10 on D+1 attributed to D),
    // both checkIn and checkOut are on the morning of checkOutDate when dayDiff === 1.
    if (assignedSpec.crossesMidnight && inMins < 12 * 60 && outMins >= inMins && dayDiff === 1) {
      durationMins = outMins - inMins;
    } else {
      durationMins = dayDiff * 1440 + (outMins - inMins);
    }
  } else if (durationMins < 0) {
    durationMins += 1440;
  }

  const actualHours = Number((durationMins / 60).toFixed(2));

  // Shift length in minutes
  const shiftLengthMins = ((shiftEndMins - shiftStartMins + 1440) % 1440) || assignedSpec.workingHours * 60;

  // Check-in offset relative to shift start in range [-360, +1080)
  let inOffset = inMins - shiftStartMins;
  if (inOffset < -360) inOffset += 1440;
  if (inOffset >= 1080) inOffset -= 1440;

  // Out offset relative to shift start
  const outOffset = inOffset + durationMins;

  // 1) Delay minutes
  let delayMinutes = 0;
  if (inOffset > rules.checkInGraceMinutes) {
    delayMinutes =
      rules.lateCalculationMode === 'after_grace'
        ? inOffset - rules.checkInGraceMinutes
        : inOffset;
  }

  // 2) Early leave minutes (with configurable early leave grace, default 5 mins)
  const earlyRaw = shiftLengthMins - outOffset;
  const earlyLeaveMinutes = earlyRaw > rules.earlyLeaveGraceMinutes ? earlyRaw : 0;

  // 3) Half-day deduction calculation
  let halfDayDeduction = false;
  let halfDayReason: string | undefined;
  const halfShiftHours = assignedSpec.workingHours / 2;
  const lessThanHalf = actualHours < halfShiftHours;
  const exceededPenalty = delayMinutes + earlyLeaveMinutes >= rules.halfDayPenaltyThresholdMinutes;

  if (
    (rules.halfDayMode === 'less_than_half_shift' && lessThanHalf) ||
    (rules.halfDayMode === 'by_penalty_minutes' && exceededPenalty) ||
    (rules.halfDayMode === 'either' && (lessThanHalf || exceededPenalty))
  ) {
    halfDayDeduction = true;
    halfDayReason = lessThanHalf
      ? `ساعات العمل (${actualHours} س) أقل من نصف ساعات الوردية (${halfShiftHours} س)`
      : `إجمالي التأخير والانصراف المبكر (${delayMinutes + earlyLeaveMinutes} د) بلغ حد الخصم (${rules.halfDayPenaltyThresholdMinutes} د)`;
  }

  // 4) Overtime calculation (Regular vs Friday, NEVER double counted)
  let overtimeHours = 0;
  let fridayOvertimeHours = 0;
  let pendingOvertimeHours = 0;

  if (isFri) {
    // Clear regular overtime alerts from non-Friday if re-evaluated
    alertSet.delete('large_overtime');

    if (rules.splitFriday2AtMidnight && assignedSpec.shiftNumber === 'friday_2' && assignedSpec.crossesMidnight) {
      // Split hours at 00:00: Friday portion = (1440 - inMins), Saturday portion = outMins (when crossed midnight)
      const fridayPortionMins = Math.min(durationMins, Math.max(0, 1440 - inMins));
      const satPortionMins = Math.max(0, durationMins - fridayPortionMins);

      const friEffectiveMins =
        rules.fridayOvertimeMode === '8h_base_plus_excess'
          ? Math.max(0, fridayPortionMins - 8 * 60)
          : fridayPortionMins;

      fridayOvertimeHours = Number(
        (roundOvertimeMinutes(friEffectiveMins, rules.overtimeRoundingMinutes, rules.overtimeRoundingDirection) / 60).toFixed(2)
      );
      overtimeHours = Number(
        (roundOvertimeMinutes(satPortionMins, rules.overtimeRoundingMinutes, rules.overtimeRoundingDirection) / 60).toFixed(2)
      );
    } else {
      // Default: attribute ALL Friday Shift 2 (20:00 -> 08:00 Sat) hours to Friday
      const friEffectiveMins =
        rules.fridayOvertimeMode === '8h_base_plus_excess'
          ? Math.max(0, durationMins - 8 * 60)
          : durationMins;

      fridayOvertimeHours = Number(
        (roundOvertimeMinutes(friEffectiveMins, rules.overtimeRoundingMinutes, rules.overtimeRoundingDirection) / 60).toFixed(2)
      );
      overtimeHours = 0;
    }
  } else {
    // Regular day (Sat - Thu)
    const rawOtMins = outOffset - shiftLengthMins;
    const completedBasicHours = !rules.requireFullShiftForOvertime || actualHours >= assignedSpec.workingHours;

    if (completedBasicHours && rawOtMins >= rules.overtimeMinThresholdMinutes) {
      const roundedOtMins = roundOvertimeMinutes(
        rawOtMins,
        rules.overtimeRoundingMinutes,
        rules.overtimeRoundingDirection
      );
      const calculatedOtHours = Number((roundedOtMins / 60).toFixed(2));

      if (calculatedOtHours > rules.largeOvertimeThresholdHours) {
        if (!rec.overtimeApproved) {
          alertSet.add('large_overtime');
          pendingOvertimeHours = calculatedOtHours;
          if (rules.holdLargeOvertimeForApproval) {
            overtimeHours = 0;
            noteParts.push(`إضافي كبير (${calculatedOtHours} س) يحتاج مراجعة واعتماد`);
          } else {
            overtimeHours = calculatedOtHours;
            noteParts.push(`إضافي كبير (${calculatedOtHours} س) - يرجى المراجعة`);
          }
        } else {
          alertSet.delete('large_overtime');
          overtimeHours = calculatedOtHours;
          noteParts.push(`تم اعتماد إضافي كبير (${calculatedOtHours} س)`);
        }
      } else {
        alertSet.delete('large_overtime');
        overtimeHours = calculatedOtHours;
      }
    } else {
      alertSet.delete('large_overtime');
    }
  }

  // Clean obsolete missing alerts since both punches exist
  alertSet.delete('missing_checkin');
  alertSet.delete('missing_checkout');

  let finalStatus = rec.status;
  if (!isManualLeaveOrAbsent) {
    if (delayMinutes > 0) {
      finalStatus = 'late';
    } else if (earlyLeaveMinutes > 0 && delayMinutes === 0 && actualHours < assignedSpec.workingHours) {
      finalStatus = 'early_leave';
    } else {
      finalStatus = 'present';
    }
  }

  const alertsArr = Array.from(alertSet);

  return {
    ...rec,
    employeeCode: empCode,
    department,
    dayNameAr,
    checkIn,
    checkOut,
    delayMinutes,
    earlyLeaveMinutes,
    actualHours,
    overtimeHours,
    fridayOvertimeHours,
    pendingOvertimeHours,
    halfDayDeduction,
    halfDayReason,
    status: finalStatus,
    shiftId: assignedSpec.id,
    shiftName: assignedSpec.name,
    shiftNumber: assignedSpec.shiftNumber,
    isFridayWork: isFri,
    isInferredShift: weeklyInfo.isInferred || rec.isInferredShift,
    needsReview: alertsArr.length > 0,
    reviewAlertTypes: alertsArr,
    reviewNotes: noteParts.join(' | ') || undefined,
  };
}

// ============================================================================
// 6. CHRONOLOGICAL TIMELINE PUNCH PAIRING ENGINE
// ============================================================================

interface OpenWorkSession {
  startDateStr: string;
  checkInPunch: RawPunch;
  shiftSpec: CanonicalShiftSpec;
  isFriday: boolean;
  isInferred: boolean;
  duplicateCount: number;
  alertTypes: Set<AttendanceReviewAlertType>;
}

export function processRawPunchesToAttendance(
  rawPunches: RawPunch[],
  employees: Employee[],
  shifts: Shift[],
  existingAttendance: AttendanceRecord[] = [],
  rulesInput?: Partial<AttendanceRuleSettings>,
  onAddEmployee?: (emp: Employee) => void
): PunchProcessingResult {
  const rules = getMergedRules(rulesInput);
  const specs = getCanonicalShiftSpecs(shifts, rules);

  if (!rawPunches || rawPunches.length === 0) {
    return {
      updatedAttendance: existingAttendance,
      newRecordsGenerated: [],
      newEmployeesCreated: [],
      totalPunchesParsed: 0,
      duplicatesRemovedCount: 0,
      missingCheckoutsCount: 0,
      missingCheckinsCount: 0,
      reviewAlertsCount: 0,
      updatedDates: [],
    };
  }

  // Group raw punches by normalized employee identifier
  const empPunchesMap = new Map<string, { punches: RawPunch[]; emp?: Employee; rawCode: string; extractedName?: string }>();

  for (const punch of rawPunches) {
    const cleanCode = (punch.employeeCode || '').replace(/[\uFFFD\?]/g, '').trim();
    if (!cleanCode) continue;

    const matchedEmp = matchEmployeeByCodeOrName(cleanCode, punch.employeeName, employees);
    const groupKey = matchedEmp ? matchedEmp.id : `RAW_${cleanCode.replace(/^0+/, '') || cleanCode}`;

    if (!empPunchesMap.has(groupKey)) {
      empPunchesMap.set(groupKey, {
        punches: [],
        emp: matchedEmp,
        rawCode: cleanCode,
        extractedName: punch.employeeName,
      });
    }
    const entry = empPunchesMap.get(groupKey)!;
    entry.punches.push(punch);
    if (!entry.extractedName && punch.employeeName) {
      entry.extractedName = punch.employeeName;
    }
  }

  const newEmployeesCreated: Employee[] = [];
  const generatedMap = new Map<string, AttendanceRecord>();

  // Index existing attendance records so separate in/out imports merge cleanly
  for (const rec of existingAttendance) {
    const key = `${rec.employeeId}___${rec.date}`;
    generatedMap.set(key, rec);
  }

  const newRecordsGenerated: AttendanceRecord[] = [];
  let duplicatesRemovedCount = 0;
  const updatedDatesSet = new Set<string>();

  empPunchesMap.forEach(({ punches, emp, rawCode, extractedName }) => {
    let targetEmp = emp;
    if (!targetEmp) {
      const cleanName = (extractedName || '').replace(/[\uFFFD\?]/g, '').trim();
      const finalName =
        cleanName.length >= 2 && /[\u0600-\u06FFa-zA-Z]/.test(cleanName)
          ? cleanName
          : `موظف بصمة رقم (${rawCode})`;

      targetEmp = {
        id: `emp-dat-${rawCode}`,
        employeeCode: rawCode,
        name: finalName,
        position: 'موظف بصمة',
        department: 'عام',
        iqamaOrIdNumber: rawCode,
        phone: '',
        email: '',
        joinDate: punches[0]?.dateStr || new Date().toISOString().split('T')[0],
        iqamaExpiryDate: '',
        contractType: '',
        contractExpiryDate: '',
        bankName: '',
        bankAccount: '',
        avatar: '',
        baseSalary: 0,
        housingAllowance: 0,
        transportAllowance: 0,
        otherAllowances: 0,
        gosiInsurance: 0,
        status: 'active',
      };
      if (onAddEmployee) {
        onAddEmployee(targetEmp);
      }
      newEmployeesCreated.push(targetEmp);
    }

    // 1. Sort all punches chronologically by UTC timestamp
    const sorted = [...punches].sort((a, b) => a.dtMs - b.dtMs);

    // 2. Deduplicate consecutive punches within < duplicatePunchMinutes (default 5 min)
    const dedupThresholdMs = rules.duplicatePunchMinutes * 60_000;
    const debounced: RawPunch[] = [];
    const duplicateCountsByDate = new Map<string, number>();

    for (const p of sorted) {
      if (debounced.length === 0) {
        debounced.push(p);
        continue;
      }
      const prev = debounced[debounced.length - 1];
      const diffMs = p.dtMs - prev.dtMs;
      if (diffMs < dedupThresholdMs) {
        duplicatesRemovedCount++;
        duplicateCountsByDate.set(prev.dateStr, (duplicateCountsByDate.get(prev.dateStr) || 0) + 1);
        // If existing was 'auto' and new has explicit type, keep explicit type
        if (prev.punchType === 'auto' && p.punchType !== 'auto') {
          prev.punchType = p.punchType;
        }
      } else {
        debounced.push(p);
      }
    }

    // Group debounced punches by Saturday-Friday week for shift inference
    const weekPunchesMap = new Map<string, RawPunch[]>();
    for (const p of debounced) {
      const ws = getSaturdayWeekStart(p.dateStr);
      if (!weekPunchesMap.has(ws)) weekPunchesMap.set(ws, []);
      weekPunchesMap.get(ws)!.push(p);
    }

    // 3. Pair punches chronologically across days (handling Shift 3 & Friday Shift 2 midnight crossing)
    const sessions: Array<{
      dateStr: string;
      checkIn: string;
      checkOut: string;
      checkOutDate?: string;
      shiftSpec: CanonicalShiftSpec;
      isFriday: boolean;
      isInferred: boolean;
      duplicateCount: number;
      alertTypes: AttendanceReviewAlertType[];
      weekPunches: RawPunch[];
    }> = [];

    let openSession: OpenWorkSession | null = null;

    const closeOpenAsMissing = (sess: OpenWorkSession) => {
      const alerts = new Set<AttendanceReviewAlertType>(sess.alertTypes);
      alerts.add('missing_checkout');
      sessions.push({
        dateStr: sess.startDateStr,
        checkIn: sess.checkInPunch.timeStr,
        checkOut: '-',
        shiftSpec: sess.shiftSpec,
        isFriday: sess.isFriday,
        isInferred: sess.isInferred,
        duplicateCount: sess.duplicateCount,
        alertTypes: Array.from(alerts),
        weekPunches: weekPunchesMap.get(getSaturdayWeekStart(sess.startDateStr)) || [],
      });
    };

    const pickShiftForStartPunch = (
      p: RawPunch,
      startDateStr: string
    ): {
      shiftSpec: CanonicalShiftSpec;
      isFriday: boolean;
      isInferred: boolean;
      alerts: Set<AttendanceReviewAlertType>;
    } => {
      const alerts = new Set<AttendanceReviewAlertType>();
      const ws = getSaturdayWeekStart(startDateStr);
      const weekPunches = weekPunchesMap.get(ws) || [];
      const weekly = getExpectedWeeklyShiftForDate(targetEmp, startDateStr, specs, weekPunches);
      if (weekly.isInferred) alerts.add('inferred_shift');

      const fri = isFridayDate(startDateStr);
      const inM = timeToMinutes(p.timeStr);

      if (fri) {
        const dF1 = circularMinuteDistance(inM, timeToMinutes(specs.friday_1.startTime));
        const dF2 = circularMinuteDistance(inM, timeToMinutes(specs.friday_2.startTime));
        const chosen = dF2 < dF1 ? specs.friday_2 : specs.friday_1;
        const allowed = getAllowedFridayShifts(weekly.shiftNumber, rules);
        if (allowed.reviewRequiredForShift3) {
          alerts.add('shift3_friday');
        } else if (
          allowed.expected.length > 0 &&
          !allowed.expected.includes(chosen.shiftNumber as 'friday_1' | 'friday_2')
        ) {
          alerts.add('unexpected_shift');
        }
        return { shiftSpec: chosen, isFriday: true, isInferred: weekly.isInferred, alerts };
      }

      // Regular day Sat - Thu
      const expectedSpec = specs[weekly.shiftNumber];
      const distExpected = circularMinuteDistance(inM, timeToMinutes(expectedSpec.startTime));
      let chosen = expectedSpec;
      if (distExpected > 180) {
        // Check if closer to another shift
        const candidates = [specs[1], specs[2], specs[3]];
        let minD = distExpected;
        for (const c of candidates) {
          const d = circularMinuteDistance(inM, timeToMinutes(c.startTime));
          if (d < minD) {
            minD = d;
            chosen = c;
          }
        }
        if (chosen.shiftNumber !== expectedSpec.shiftNumber && !weekly.isInferred) {
          alerts.add('unexpected_shift');
        }
      }
      return { shiftSpec: chosen, isFriday: false, isInferred: weekly.isInferred, alerts };
    };

    for (let i = 0; i < debounced.length; i++) {
      const p = debounced[i];
      const pMins = timeToMinutes(p.timeStr);

      // A. Check if `p` can pair with an active `openSession`
      if (openSession) {
        const elapsedHours = (p.dtMs - openSession.checkInPunch.dtMs) / 3_600_000;
        const sameDay = p.dateStr === openSession.startDateStr;
        const nextDay = p.dateStr === addDaysToDateStr(openSession.startDateStr, 1);

        const canPairAsCheckout = (() => {
          // Never pair if more than 19 hours apart or < 0.33h (20 min) unless explicit check_out
          if (elapsedHours < 0.25 || elapsedHours > 19) return false;

          if (p.punchType === 'check_out') return true;
          if (p.punchType === 'check_in') return false; // Explicit check_in starts new shift if previous missed checkout

          // p.punchType === 'auto'
          if (sameDay) {
            // Normal day shift or same-day checkout
            // Exception: if employee had Shift 1 yesterday? No, sameDay means checkIn was already earlier today!
            // If checkIn was morning (08:00) and p is night (23:00), check if there's a morning punch tomorrow (meaning 23:00 is Shift 3 start!)
            const nextPunch = debounced[i + 1];
            if (
              pMins >= 19 * 60 &&
              timeToMinutes(openSession.checkInPunch.timeStr) <= 10 * 60 &&
              nextPunch &&
              nextPunch.dateStr === addDaysToDateStr(p.dateStr, 1) &&
              timeToMinutes(nextPunch.timeStr) <= 11 * 60 &&
              !openSession.shiftSpec.crossesMidnight
            ) {
              // p (e.g. 22:50) is likely opening tonight's Shift 3, leaving today's 08:00 missing checkout!
              return false;
            }
            return true;
          }

          if (nextDay && openSession.shiftSpec.crossesMidnight && pMins <= 12 * 60 + 30) {
            // Night shift (Shift 3 or Friday Shift 2) checkout next morning!
            return true;
          }

          // Also if non-crossesMidnight shift entered late evening (>= 18:00) and exited morning
          if (nextDay && timeToMinutes(openSession.checkInPunch.timeStr) >= 18 * 60 && pMins <= 12 * 60 + 30) {
            return true;
          }

          return false;
        })();

        if (canPairAsCheckout) {
          const dupCount =
            (duplicateCountsByDate.get(openSession.startDateStr) || 0) +
            (!sameDay ? duplicateCountsByDate.get(p.dateStr) || 0 : 0);
          if (dupCount > 0) openSession.alertTypes.add('duplicate_punches');

          sessions.push({
            dateStr: openSession.startDateStr,
            checkIn: openSession.checkInPunch.timeStr,
            checkOut: p.timeStr,
            checkOutDate: !sameDay ? p.dateStr : undefined,
            shiftSpec: openSession.shiftSpec,
            isFriday: openSession.isFriday,
            isInferred: openSession.isInferred,
            duplicateCount: dupCount,
            alertTypes: Array.from(openSession.alertTypes),
            weekPunches: weekPunchesMap.get(getSaturdayWeekStart(openSession.startDateStr)) || [],
          });
          openSession = null;
          continue;
        } else {
          // Current punch doesn't close openSession -> close openSession as missing checkout
          closeOpenAsMissing(openSession);
          openSession = null;
        }
      }

      // B. No openSession active now -> inspect `p`
      // B1. First check if `p` is an explicit `check_out` (or morning `out` without checkIn) that matches an existing open attendance record in storage (from previous separate `in.xls` import!)
      const prevDateStr = addDaysToDateStr(p.dateStr, -1);
      if (p.punchType === 'check_out') {
        const existingPrevOpen = generatedMap.get(`${targetEmp.id}___${prevDateStr}`);
        if (
          existingPrevOpen &&
          existingPrevOpen.checkIn &&
          existingPrevOpen.checkIn !== '-' &&
          (!existingPrevOpen.checkOut || existingPrevOpen.checkOut === '-') &&
          pMins <= 12 * 60 + 30 &&
          timeToMinutes(existingPrevOpen.checkIn) >= 17 * 60
        ) {
          sessions.push({
            dateStr: prevDateStr,
            checkIn: existingPrevOpen.checkIn,
            checkOut: p.timeStr,
            checkOutDate: p.dateStr,
            shiftSpec: pickShiftForStartPunch({ ...p, dateStr: prevDateStr, timeStr: existingPrevOpen.checkIn }, prevDateStr).shiftSpec,
            isFriday: isFridayDate(prevDateStr),
            isInferred: !!existingPrevOpen.isInferredShift,
            duplicateCount: duplicateCountsByDate.get(p.dateStr) || 0,
            alertTypes: existingPrevOpen.reviewAlertTypes || [],
            weekPunches: weekPunchesMap.get(getSaturdayWeekStart(prevDateStr)) || [],
          });
          continue;
        }

        const existingSameOpen = generatedMap.get(`${targetEmp.id}___${p.dateStr}`);
        if (
          existingSameOpen &&
          existingSameOpen.checkIn &&
          existingSameOpen.checkIn !== '-' &&
          (!existingSameOpen.checkOut || existingSameOpen.checkOut === '-')
        ) {
          const dupOutCount = duplicateCountsByDate.get(p.dateStr) || 0;
          const mergedDupCount = (existingSameOpen.duplicatePunchesCount || 0) + dupOutCount;
          const mergedRec = evaluateAttendanceRecord(
            {
              ...existingSameOpen,
              checkOut: p.timeStr,
              hasDuplicatePunches: existingSameOpen.hasDuplicatePunches || dupOutCount > 0,
              duplicatePunchesCount: mergedDupCount,
            },
            shifts,
            employees,
            rules,
            weekPunchesMap.get(getSaturdayWeekStart(p.dateStr))
          );
          generatedMap.set(`${targetEmp.id}___${p.dateStr}`, mergedRec);
          newRecordsGenerated.push(mergedRec);
          updatedDatesSet.add(p.dateStr);
          continue;
        }

        // Orphan check-out (no check-in found): check if morning ~08:00 Saturday belongs to Friday 2!
        let orphanDate = p.dateStr;
        let orphanShiftSpec: CanonicalShiftSpec;
        const orphanAlerts = new Set<AttendanceReviewAlertType>(['missing_checkin']);
        const prevWeekly = getExpectedWeeklyShiftForDate(
          targetEmp,
          prevDateStr,
          specs,
          weekPunchesMap.get(getSaturdayWeekStart(prevDateStr))
        );
        if (
          isFridayDate(prevDateStr) &&
          prevWeekly.shiftNumber === 1 &&
          pMins <= 10 * 60
        ) {
          orphanDate = prevDateStr;
          orphanShiftSpec = specs.friday_2;
        } else if (prevWeekly.shiftNumber === 3 && pMins <= 10 * 60) {
          orphanDate = prevDateStr;
          orphanShiftSpec = specs[3];
        } else {
          const picked = pickShiftForStartPunch(p, p.dateStr);
          orphanShiftSpec = picked.shiftSpec;
          if (picked.isInferred) orphanAlerts.add('inferred_shift');
        }

        sessions.push({
          dateStr: orphanDate,
          checkIn: '-',
          checkOut: p.timeStr,
          checkOutDate: orphanDate !== p.dateStr ? p.dateStr : undefined,
          shiftSpec: orphanShiftSpec,
          isFriday: isFridayDate(orphanDate),
          isInferred: false,
          duplicateCount: duplicateCountsByDate.get(p.dateStr) || 0,
          alertTypes: Array.from(orphanAlerts),
          weekPunches: weekPunchesMap.get(getSaturdayWeekStart(orphanDate)) || [],
        });
        continue;
      }

      // B2. Check if `p` is a Saturday ~08:00 (or any morning) 'auto' punch with NO check-in the night before,
      // vs Shift 1 check-in:
      // Rule: If yesterday was Shift 3 / Friday 2 AND there was NO check-in yesterday, AND next punch is later today around 16:00 -> Wait:
      // If Saturday has 08:00 and 16:00 -> that's Saturday Shift 1!
      // If Saturday has ONLY 08:00 (and 23:00 or nothing) AND employee's previous week was Shift 1 (so Friday was Friday Shift 2: 20:00 -> 08:00),
      // wait: if Saturday week is Shift 1, 08:00 is Shift 1 check-in without checkout unless Friday 20:00 exists (which would already be openSession!).
      // If Saturday week is Shift 3 (after Friday 2 of Shift 1!), and Saturday has 08:00 + 23:00 without Friday 20:00 punch:
      // 08:00 on a Shift-3 week is clearly a morning checkout of yesterday (Friday 2)!
      if (p.punchType === 'auto' && pMins >= 5 * 60 && pMins <= 10 * 60 + 30) {
        const currentWeekly = getExpectedWeeklyShiftForDate(
          targetEmp,
          p.dateStr,
          specs,
          weekPunchesMap.get(getSaturdayWeekStart(p.dateStr))
        );
        const prevWeekly = getExpectedWeeklyShiftForDate(
          targetEmp,
          prevDateStr,
          specs,
          weekPunchesMap.get(getSaturdayWeekStart(prevDateStr))
        );
        const prevWasNightShift =
          prevWeekly.shiftNumber === 3 ||
          (isFridayDate(prevDateStr) && prevWeekly.shiftNumber === 1);
        const todayIsNightOrEvening = !currentWeekly.isInferred && currentWeekly.shiftNumber !== 1;

        // If today is Friday and next punch is same-day Friday evening (~17:00-21:30) with NO next-day morning exit,
        // then today's 08:00 -> 20:00 is Friday Shift 1 (not yesterday's orphan exit).
        const nextPunch = debounced[i + 1];
        const nextNextPunch = debounced[i + 2];
        const isFridayShift1Pair =
          isFridayDate(p.dateStr) &&
          nextPunch &&
          nextPunch.dateStr === p.dateStr &&
          timeToMinutes(nextPunch.timeStr) >= 16 * 60 &&
          timeToMinutes(nextPunch.timeStr) <= 21 * 60 + 30 &&
          !(
            nextNextPunch &&
            nextNextPunch.dateStr === addDaysToDateStr(p.dateStr, 1) &&
            timeToMinutes(nextNextPunch.timeStr) <= 11 * 60
          );

        if (prevWasNightShift && todayIsNightOrEvening && !isFridayShift1Pair) {
          const prevSpec = isFridayDate(prevDateStr) ? specs.friday_2 : specs[3];
          sessions.push({
            dateStr: prevDateStr,
            checkIn: '-',
            checkOut: p.timeStr,
            checkOutDate: p.dateStr,
            shiftSpec: prevSpec,
            isFriday: isFridayDate(prevDateStr),
            isInferred: prevWeekly.isInferred,
            duplicateCount: duplicateCountsByDate.get(p.dateStr) || 0,
            alertTypes: ['missing_checkin'],
            weekPunches: weekPunchesMap.get(getSaturdayWeekStart(prevDateStr)) || [],
          });
          continue;
        }
      }

      // B3. Check if `p` is a late night-shift check-in AFTER midnight (00:00 - 02:30)
      let sessionStartDate = p.dateStr;
      if (pMins >= 0 && pMins <= 150) {
        const prevWeekly = getExpectedWeeklyShiftForDate(
          targetEmp,
          prevDateStr,
          specs,
          weekPunchesMap.get(getSaturdayWeekStart(prevDateStr))
        );
        if (prevWeekly.shiftNumber === 3 || (isFridayDate(prevDateStr) && prevWeekly.shiftNumber === 1)) {
          sessionStartDate = prevDateStr;
        }
      }

      const picked = pickShiftForStartPunch(p, sessionStartDate);
      const dupCnt = duplicateCountsByDate.get(sessionStartDate) || 0;
      if (dupCnt > 0) picked.alerts.add('duplicate_punches');

      openSession = {
        startDateStr: sessionStartDate,
        checkInPunch: p,
        shiftSpec: picked.shiftSpec,
        isFriday: picked.isFriday,
        isInferred: picked.isInferred,
        duplicateCount: dupCnt,
        alertTypes: picked.alerts,
      };
    }

    if (openSession) {
      closeOpenAsMissing(openSession);
      openSession = null;
    }

    // 4. Evaluate each session and merge cleanly into `generatedMap`
    for (const sess of sessions) {
      const recKey = `${targetEmp.id}___${sess.dateStr}`;
      const existing = generatedMap.get(recKey);

      const baseRecord: AttendanceRecord = {
        id: existing?.id || `att-${targetEmp.id}-${sess.dateStr}`,
        employeeId: targetEmp.id,
        employeeCode: targetEmp.employeeCode || rawCode,
        employeeName: targetEmp.name,
        department: targetEmp.department || 'عام',
        date: sess.dateStr,
        checkIn: sess.checkIn !== '-' ? sess.checkIn : (existing?.checkIn || '-'),
        checkOut: sess.checkOut !== '-' ? sess.checkOut : (existing?.checkOut || '-'),
        checkOutDate: sess.checkOutDate || existing?.checkOutDate,
        delayMinutes: 0,
        earlyLeaveMinutes: 0,
        status: 'present',
        shiftId: sess.shiftSpec.id,
        shiftName: sess.shiftSpec.name,
        shiftNumber: sess.shiftSpec.shiftNumber,
        isFridayWork: sess.isFriday,
        isInferredShift: sess.isInferred,
        hasDuplicatePunches: sess.duplicateCount > 0,
        duplicatePunchesCount: sess.duplicateCount,
        reviewAlertTypes: sess.alertTypes,
        overtimeApproved: existing?.overtimeApproved,
        verificationMethod: existing?.verificationMethod || 'biometric',
        notes: existing?.notes || 'تم الاستيراد والمعالجة الزمنية التلقائية',
      };

      const evaluated = evaluateAttendanceRecord(
        baseRecord,
        shifts,
        employees,
        rules,
        sess.weekPunches
      );

      generatedMap.set(recKey, evaluated);
      newRecordsGenerated.push(evaluated);
      updatedDatesSet.add(sess.dateStr);
    }
  });

  const allAttendance = Array.from(generatedMap.values()).sort((a, b) =>
    b.date.localeCompare(a.date) || (a.employeeCode || '').localeCompare(b.employeeCode || '')
  );

  const missingCheckoutsCount = newRecordsGenerated.filter(
    (r) => r.reviewAlertTypes?.includes('missing_checkout')
  ).length;
  const missingCheckinsCount = newRecordsGenerated.filter(
    (r) => r.reviewAlertTypes?.includes('missing_checkin')
  ).length;
  const reviewAlertsCount = newRecordsGenerated.filter((r) => r.needsReview).length;

  return {
    updatedAttendance: allAttendance,
    newRecordsGenerated,
    newEmployeesCreated,
    totalPunchesParsed: rawPunches.length,
    duplicatesRemovedCount,
    missingCheckoutsCount,
    missingCheckinsCount,
    reviewAlertsCount,
    updatedDates: Array.from(updatedDatesSet).sort(),
  };
}

// ============================================================================
// 7. MONTHLY SUMMARY ENGINE PER EMPLOYEE
// ============================================================================

export function computeMonthlyEmployeeSummaries(
  attendanceRecords: AttendanceRecord[],
  employees: Employee[],
  monthPrefix: string // e.g. "2026-12"
): MonthlyEmployeeSummary[] {
  const monthRecs = attendanceRecords.filter((r) => !monthPrefix || (r.date && r.date.startsWith(monthPrefix)));
  const summaryMap = new Map<string, MonthlyEmployeeSummary>();

  // Initialize from employees list so active employees show up cleanly
  for (const emp of employees) {
    summaryMap.set(emp.id, {
      employeeId: emp.id,
      employeeCode: emp.employeeCode || emp.id,
      employeeName: emp.name,
      department: emp.department || 'عام',
      month: monthPrefix,
      attendanceDays: 0,
      totalDelayMinutes: 0,
      totalEarlyLeaveMinutes: 0,
      halfDaysCount: 0,
      totalRegularOvertimeHours: 0,
      totalFridayOvertimeHours: 0,
      totalActualHours: 0,
      reviewAlertsCount: 0,
    });
  }

  for (const rec of monthRecs) {
    const matchedEmp = matchEmployeeByCodeOrName(rec.employeeCode || rec.employeeId, rec.employeeName, employees);
    const key = matchedEmp ? matchedEmp.id : (rec.employeeId || rec.employeeName);

    if (!summaryMap.has(key)) {
      summaryMap.set(key, {
        employeeId: rec.employeeId,
        employeeCode: rec.employeeCode || matchedEmp?.employeeCode || rec.employeeId,
        employeeName: matchedEmp?.name || rec.employeeName,
        department: matchedEmp?.department || rec.department || 'عام',
        month: monthPrefix,
        attendanceDays: 0,
        totalDelayMinutes: 0,
        totalEarlyLeaveMinutes: 0,
        halfDaysCount: 0,
        totalRegularOvertimeHours: 0,
        totalFridayOvertimeHours: 0,
        totalActualHours: 0,
        reviewAlertsCount: 0,
      });
    }

    const item = summaryMap.get(key)!;
    const isCountedPresent =
      rec.status === 'present' ||
      rec.status === 'late' ||
      rec.status === 'early_leave' ||
      (rec.checkIn && rec.checkIn !== '-' && rec.checkOut && rec.checkOut !== '-');

    if (isCountedPresent) {
      item.attendanceDays += 1;
    }
    item.totalDelayMinutes += Number(rec.delayMinutes || 0);
    item.totalEarlyLeaveMinutes += Number(rec.earlyLeaveMinutes || 0);
    if (rec.halfDayDeduction) {
      item.halfDaysCount += 1;
    }
    item.totalRegularOvertimeHours = Number(
      (item.totalRegularOvertimeHours + Number(rec.overtimeHours || 0)).toFixed(2)
    );
    item.totalFridayOvertimeHours = Number(
      (item.totalFridayOvertimeHours + Number(rec.fridayOvertimeHours || 0)).toFixed(2)
    );
    item.totalActualHours = Number(
      (item.totalActualHours + Number(rec.actualHours || 0)).toFixed(2)
    );
    if (rec.needsReview) {
      item.reviewAlertsCount += 1;
    }
  }

  return Array.from(summaryMap.values()).filter(
    (s) => s.attendanceDays > 0 || s.reviewAlertsCount > 0 || monthRecs.some((r) => r.employeeId === s.employeeId)
  );
}
