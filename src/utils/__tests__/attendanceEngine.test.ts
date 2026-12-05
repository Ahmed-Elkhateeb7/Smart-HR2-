import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  computeMonthlyEmployeeSummaries,
  evaluateAttendanceRecord,
  getCanonicalShiftSpecs,
  getExpectedWeeklyShiftForDate,
  getSaturdayWeekStart,
  parseAttendanceBuffers,
  processRawPunchesToAttendance,
} from '../attendanceEngine';
import { defaultAttendanceRuleSettings, initialShifts } from '../../data/initialData';
import { AttendanceRecord, Employee } from '../../types';

function makeEmployee(overrides: Partial<Employee> = {}): Employee {
  return {
    id: 'emp-101',
    employeeCode: '101',
    name: 'أحمد محمود',
    position: 'فني تشغيل',
    department: 'التشغيل والخدمات',
    iqamaOrIdNumber: '101',
    phone: '',
    email: '',
    joinDate: '2025-01-01',
    iqamaExpiryDate: '',
    contractType: '',
    contractExpiryDate: '',
    bankName: '',
    bankAccount: '',
    avatar: '',
    baseSalary: 6000,
    housingAllowance: 0,
    transportAllowance: 0,
    otherAllowances: 0,
    gosiInsurance: 0,
    status: 'active',
    anchorWeekStart: '2026-12-05',
    anchorShiftNumber: 1,
    rotationEnabled: true,
    ...overrides,
  };
}

function makeSheetBuffer(rows: any[][], bookType: XLSX.BookType = 'xls'): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const out = XLSX.write(wb, { bookType, type: 'array' }) as ArrayBuffer | Uint8Array;
  if (out instanceof ArrayBuffer) return out;
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

test('Shift 1 (08:00-16:00): check-in grace (30m), late modes, and early-leave grace (5m)', () => {
  const emp = makeEmployee({ anchorWeekStart: '2026-12-05', anchorShiftNumber: 1, rotationEnabled: false });

  // 08:29 -> within 30m grace
  const onTime = evaluateAttendanceRecord(
    {
      id: 'att-1',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05', // Saturday
      checkIn: '08:29',
      checkOut: '16:00',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(onTime.delayMinutes, 0);
  assert.equal(onTime.status, 'present');

  // 08:31 -> past 30m grace, default mode 'from_shift_start' => 31 min
  const lateFromStart = evaluateAttendanceRecord(
    {
      id: 'att-2',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05',
      checkIn: '08:31',
      checkOut: '16:00',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    { ...defaultAttendanceRuleSettings, lateCalculationMode: 'from_shift_start' }
  );
  assert.equal(lateFromStart.delayMinutes, 31);
  assert.equal(lateFromStart.status, 'late');

  // 08:31 with 'after_grace' => 1 min
  const lateAfterGrace = evaluateAttendanceRecord(
    {
      id: 'att-3',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05',
      checkIn: '08:31',
      checkOut: '16:00',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    { ...defaultAttendanceRuleSettings, lateCalculationMode: 'after_grace' }
  );
  assert.equal(lateAfterGrace.delayMinutes, 1);
  assert.equal(lateAfterGrace.status, 'late');

  // Early leave within 5m grace (15:56) => 0 early leave minutes
  const earlyGraceOk = evaluateAttendanceRecord(
    {
      id: 'att-4',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05',
      checkIn: '08:00',
      checkOut: '15:56',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(earlyGraceOk.earlyLeaveMinutes, 0);
  assert.equal(earlyGraceOk.status, 'present');

  // Early leave past 5m grace (15:50) => 10m early leave
  const earlyLeaveViolation = evaluateAttendanceRecord(
    {
      id: 'att-5',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05',
      checkIn: '08:00',
      checkOut: '15:50',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(earlyLeaveViolation.earlyLeaveMinutes, 10);
  assert.equal(earlyLeaveViolation.status, 'early_leave');
});

test('Shift 3 (23:00-08:00) midnight crossing, post-midnight arrival, and Saturday 08:02 disambiguation', () => {
  const emp = makeEmployee({
    id: 'emp-s3',
    employeeCode: '201',
    anchorWeekStart: '2026-12-05',
    anchorShiftNumber: 3,
    rotationEnabled: false,
  });

  // Scenario A: 22:44 on Saturday 2026-12-05 + 08:02 on Sunday 2026-12-06 -> single record on 2026-12-05
  const csvNight = [
    '201\t2026-12-05 22:44:00',
    '201\t2026-12-06 08:02:00',
  ].join('\n');
  const rawNight = parseAttendanceBuffers([
    { name: 'attlog.dat', buffer: new TextEncoder().encode(csvNight).buffer },
  ]);
  const resNight = processRawPunchesToAttendance(rawNight, [emp], initialShifts, [], defaultAttendanceRuleSettings);

  assert.equal(resNight.newRecordsGenerated.length, 1);
  const recA = resNight.newRecordsGenerated[0];
  assert.equal(recA.date, '2026-12-05');
  assert.equal(recA.checkIn, '22:44');
  assert.equal(recA.checkOut, '08:02');
  assert.equal(recA.checkOutDate, '2026-12-06');
  assert.equal(recA.shiftNumber, 3);
  assert.equal(recA.delayMinutes, 0);
  assert.equal(recA.actualHours, 9.3); // 558 mins / 60

  // Scenario B: Late night-shift check-in AFTER midnight (00:10 on 2026-12-06) + 08:00 on 2026-12-06
  // Should attribute to 2026-12-05 night shift, NOT compute 31.83h!
  const csvAfterMidnight = [
    '201\t2026-12-06 00:10:00',
    '201\t2026-12-06 08:00:00',
  ].join('\n');
  const rawAfter = parseAttendanceBuffers([
    { name: 'att.dat', buffer: new TextEncoder().encode(csvAfterMidnight).buffer },
  ]);
  const resAfter = processRawPunchesToAttendance(rawAfter, [emp], initialShifts, [], defaultAttendanceRuleSettings);
  assert.equal(resAfter.newRecordsGenerated.length, 1);
  const recB = resAfter.newRecordsGenerated[0];
  assert.equal(recB.date, '2026-12-05');
  assert.equal(recB.checkIn, '00:10');
  assert.equal(recB.checkOut, '08:00');
  assert.equal(recB.checkOutDate, '2026-12-06');
  assert.equal(recB.delayMinutes, 70);
  assert.equal(recB.actualHours, 7.83); // 470 mins = 7.83h (never 31.83h)

  // Scenario C: Weekly rotating employee (Week of 2026-11-28 = Shift 1, Next week 2026-12-05 = Shift 3)
  // On Saturday 2026-12-05 has 08:02 (end of Friday Shift 2 from previous week) and 23:00 (Saturday Shift 3 start)
  const rotEmp = makeEmployee({
    id: 'emp-rot',
    employeeCode: '202',
    anchorWeekStart: '2026-11-28',
    anchorShiftNumber: 1,
    rotationEnabled: true,
  });
  const csvSatMorningExit = [
    '202\t2026-12-05 08:02:00',
    '202\t2026-12-05 23:00:00',
    '202\t2026-12-06 08:00:00',
  ].join('\n');
  const rawSat = parseAttendanceBuffers([
    { name: 'att.dat', buffer: new TextEncoder().encode(csvSatMorningExit).buffer },
  ]);
  const resSat = processRawPunchesToAttendance(rawSat, [rotEmp], initialShifts, [], defaultAttendanceRuleSettings);

  const fridayRec = resSat.updatedAttendance.find((r) => r.date === '2026-12-04');
  const satRec = resSat.updatedAttendance.find((r) => r.date === '2026-12-05');
  assert.ok(fridayRec, 'Saturday 08:02 morning exit should map to Friday 2026-12-04 Shift 2');
  assert.equal(fridayRec!.checkIn, '-');
  assert.equal(fridayRec!.checkOut, '08:02');
  assert.equal(fridayRec!.shiftNumber, 'friday_2');
  assert.equal(fridayRec!.status, 'missing_punch');

  assert.ok(satRec, 'Saturday 23:00 -> Sunday 08:00 should form complete Saturday Shift 3 record');
  assert.equal(satRec!.checkIn, '23:00');
  assert.equal(satRec!.checkOut, '08:00');
  assert.equal(satRec!.checkOutDate, '2026-12-06');
  assert.equal(satRec!.shiftNumber, 3);
});

test('Friday eligibility & Friday overtime rules (Shift 2 -> Friday 1, Shift 1 -> Friday 2, Shift 3 -> review)', () => {
  // Shift 2 worker on Friday 1 (08:00 -> 20:00)
  const empS2 = makeEmployee({
    id: 'emp-s2',
    employeeCode: '301',
    anchorWeekStart: '2026-11-28',
    anchorShiftNumber: 2,
    rotationEnabled: false,
  });
  const fri1Buf = new TextEncoder().encode('301\t2026-12-04 08:00:00\n301\t2026-12-04 20:00:00').buffer;
  const resFri1 = processRawPunchesToAttendance(
    parseAttendanceBuffers([{ name: 'att.dat', buffer: fri1Buf }]),
    [empS2],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  const r1 = resFri1.newRecordsGenerated[0];
  assert.equal(r1.isFridayWork, true);
  assert.equal(r1.shiftNumber, 'friday_1');
  assert.equal(r1.fridayOvertimeHours, 12);
  assert.equal(r1.overtimeHours, 0);
  assert.equal(r1.reviewAlertTypes?.includes('unexpected_shift'), false);

  // Shift 1 worker on Friday 2 (20:00 -> 08:00 Sat) - Default (no split at midnight)
  const empS1 = makeEmployee({
    id: 'emp-s1',
    employeeCode: '302',
    anchorWeekStart: '2026-11-28',
    anchorShiftNumber: 1,
    rotationEnabled: false,
  });
  const fri2Buf = new TextEncoder().encode('302\t2026-12-04 20:00:00\n302\t2026-12-05 08:00:00').buffer;
  const rawFri2 = parseAttendanceBuffers([{ name: 'att.dat', buffer: fri2Buf }]);
  const resFri2Default = processRawPunchesToAttendance(
    rawFri2,
    [empS1],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  const r2 = resFri2Default.newRecordsGenerated[0];
  assert.equal(r2.date, '2026-12-04');
  assert.equal(r2.checkOutDate, '2026-12-05');
  assert.equal(r2.shiftNumber, 'friday_2');
  assert.equal(r2.fridayOvertimeHours, 12);
  assert.equal(r2.overtimeHours, 0);
  assert.equal(r2.reviewAlertTypes?.includes('unexpected_shift'), false);

  // Same Friday 2 record evaluated with splitFriday2AtMidnight: true => 4h Fri + 8h Sat regular OT
  const resFri2Split = evaluateAttendanceRecord(
    r2,
    initialShifts,
    [empS1],
    { ...defaultAttendanceRuleSettings, splitFriday2AtMidnight: true }
  );
  assert.equal(resFri2Split.fridayOvertimeHours, 4);
  assert.equal(resFri2Split.overtimeHours, 8);

  // Shift 3 worker working Friday with default shift3FridayRule: 'review' -> flagged for review
  const empS3 = makeEmployee({
    id: 'emp-s3-fri',
    employeeCode: '303',
    anchorWeekStart: '2026-11-28',
    anchorShiftNumber: 3,
    rotationEnabled: false,
  });
  const resFri3 = processRawPunchesToAttendance(
    parseAttendanceBuffers([{
      name: 'att.dat',
      buffer: new TextEncoder().encode('303\t2026-12-04 08:00:00\n303\t2026-12-04 20:00:00').buffer,
    }]),
    [empS3],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  assert.equal(resFri3.newRecordsGenerated[0].needsReview, true);
  assert.ok(resFri3.newRecordsGenerated[0].reviewAlertTypes?.includes('shift3_friday'));
});

test('Duplicate punch debouncing (<5m) and missing punch handling (never assumes absent)', () => {
  const emp = makeEmployee({
    id: 'emp-dup',
    employeeCode: '401',
    anchorWeekStart: '2026-11-28',
    anchorShiftNumber: 1,
    rotationEnabled: false,
  });

  // Duplicate punches on Friday (08:00 & 08:02) and Saturday (08:01 & 08:04)
  // Plus Saturday only check-in with no checkout after duplicates
  const txt = [
    '401\t2026-12-04 20:00:00',
    '401\t2026-12-04 20:02:00', // dup 2m
    '401\t2026-12-05 08:01:00',
    '401\t2026-12-05 08:04:00', // dup 3m
  ].join('\n');
  const resDup = processRawPunchesToAttendance(
    parseAttendanceBuffers([{ name: 'att.dat', buffer: new TextEncoder().encode(txt).buffer }]),
    [emp],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  assert.equal(resDup.duplicatesRemovedCount, 2);
  assert.equal(resDup.newRecordsGenerated.length, 1);
  const fri = resFriCheck(resDup.newRecordsGenerated[0]);
  assert.equal(fri.hasDuplicatePunches, true);
  assert.equal(fri.duplicatePunchesCount, 2);
  assert.ok(fri.reviewAlertTypes?.includes('duplicate_punches'));

  // Missing checkout on Shift 3 night punch 22:44 (never marks absent!)
  const empS3 = makeEmployee({
    id: 'emp-miss',
    employeeCode: '402',
    anchorWeekStart: '2026-12-05',
    anchorShiftNumber: 3,
    rotationEnabled: false,
  });
  const missingOutRes = processRawPunchesToAttendance(
    parseAttendanceBuffers([{
      name: 'in.dat',
      buffer: new TextEncoder().encode('402\t2026-12-05 22:44:00').buffer,
    }]),
    [empS3],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  assert.equal(missingOutRes.missingCheckoutsCount, 1);
  const missOutRec = missingOutRes.newRecordsGenerated[0];
  assert.equal(missOutRec.status, 'missing_punch');
  assert.equal(missOutRec.overtimeHours, 0);
  assert.equal(missOutRec.halfDayDeduction, false);
  assert.ok(missOutRec.reviewAlertTypes?.includes('missing_checkout'));

  // Exit-only punch from out.xls -> missing_checkin
  const missingInRes = processRawPunchesToAttendance(
    parseAttendanceBuffers([{
      name: 'out.dat',
      buffer: new TextEncoder().encode('402\t2026-12-07 16:00:00').buffer,
    }]),
    [empS3],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );
  assert.equal(missingInRes.missingCheckinsCount, 1);
  assert.equal(missingInRes.newRecordsGenerated[0].status, 'missing_punch');
  assert.ok(missingInRes.newRecordsGenerated[0].reviewAlertTypes?.includes('missing_checkin'));
});

function resFriCheck(r: AttendanceRecord): AttendanceRecord {
  return r;
}

test('Weekly rotation (3 -> 2 -> 1 -> 3) across month & year boundaries + unknown shift inference', () => {
  const specs = getCanonicalShiftSpecs(initialShifts, defaultAttendanceRuleSettings);
  const emp = makeEmployee({
    anchorWeekStart: '2026-11-28', // Saturday
    anchorShiftNumber: 3,
    rotationEnabled: true,
  });

  // Sat-Fri week checks across month (Nov->Dec) and year (2026->2027)
  assert.equal(getSaturdayWeekStart('2026-12-04'), '2026-11-28'); // Fri belongs to Sat Nov 28 week
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-11-28', specs).shiftNumber, 3);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-12-04', specs).shiftNumber, 3);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-12-05', specs).shiftNumber, 2);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-12-12', specs).shiftNumber, 1);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-12-19', specs).shiftNumber, 3);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2026-12-26', specs).shiftNumber, 2);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2027-01-02', specs).shiftNumber, 1);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2027-01-09', specs).shiftNumber, 3);
  assert.equal(getExpectedWeeklyShiftForDate(emp, '2027-01-16', specs).shiftNumber, 2);

  // Unknown anchor -> infers Shift 2 from 15:55 / 23:05 punches and marks isInferredShift
  const unknownEmp = makeEmployee({
    id: 'emp-unk',
    employeeCode: '501',
    anchorWeekStart: undefined,
    anchorShiftNumber: undefined,
    rotationEnabled: true,
  });
  const rawUnk = parseAttendanceBuffers([{
    name: 'att.dat',
    buffer: new TextEncoder().encode('501\t2026-12-05 15:55:00\n501\t2026-12-05 23:05:00').buffer,
  }]);
  const resUnk = processRawPunchesToAttendance(rawUnk, [unknownEmp], initialShifts, [], defaultAttendanceRuleSettings);
  assert.equal(resUnk.newRecordsGenerated[0].shiftNumber, 2);
  assert.equal(resUnk.newRecordsGenerated[0].isInferredShift, true);
  assert.ok(resUnk.newRecordsGenerated[0].reviewAlertTypes?.includes('inferred_shift'));
});

test('Regular OT, Large OT approval hold (>4h), incomplete shift OT suppression, and half-day deduction', () => {
  const emp = makeEmployee({ anchorWeekStart: '2026-12-05', anchorShiftNumber: 1, rotationEnabled: false });

  // Normal OT: 08:00 -> 19:00 = 11h => 3h regular overtime (< 4h hold threshold)
  const normalOt = evaluateAttendanceRecord(
    {
      id: 'ot-1',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-05',
      checkIn: '08:00',
      checkOut: '19:00',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(normalOt.overtimeHours, 3);
  assert.equal(normalOt.pendingOvertimeHours, 0);
  assert.equal(normalOt.reviewAlertTypes?.includes('large_overtime'), false);

  // Large OT: 08:02 -> 22:53 => raw OT after 16:00 is 413m (floored to 15m = 405m = 6.75h > 4h)
  const largeOt = evaluateAttendanceRecord(
    {
      id: 'ot-2',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-06',
      checkIn: '08:02',
      checkOut: '22:53',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(largeOt.pendingOvertimeHours, 6.75);
  assert.equal(largeOt.overtimeHours, 0); // Held for supervisor approval
  assert.ok(largeOt.reviewAlertTypes?.includes('large_overtime'));

  // Approving large OT releases 6.75h and clears alert
  const approvedLargeOt = evaluateAttendanceRecord(
    { ...largeOt, overtimeApproved: true },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(approvedLargeOt.overtimeHours, 6.75);
  assert.equal(approvedLargeOt.reviewAlertTypes?.includes('large_overtime'), false);

  // Incomplete base hours: 09:30 -> 16:40 = 7.17h (< 8h full shift) => 0 overtime when requireFullShiftForOvertime=true
  const incompleteOt = evaluateAttendanceRecord(
    {
      id: 'ot-3',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-07',
      checkIn: '09:30',
      checkOut: '16:40',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'late',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(incompleteOt.overtimeHours, 0);
  assert.equal(incompleteOt.delayMinutes, 90);

  // Half-day deduction: 08:00 -> 11:30 = 3.5h (< 4h half shift)
  const halfDay = evaluateAttendanceRecord(
    {
      id: 'hd-1',
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      department: emp.department,
      date: '2026-12-08',
      checkIn: '08:00',
      checkOut: '11:30',
      delayMinutes: 0,
      earlyLeaveMinutes: 0,
      status: 'present',
      shiftName: '',
    },
    initialShifts,
    [emp],
    defaultAttendanceRuleSettings
  );
  assert.equal(halfDay.halfDayDeduction, true);
  assert.ok(halfDay.halfDayReason && halfDay.halfDayReason.length > 0);
});

test('Binary in.xls + out.xls multi-file import & Monthly Summary aggregation', () => {
  const emp1 = makeEmployee({
    id: 'emp-xls-1',
    employeeCode: '601',
    name: 'سعيد علي',
    anchorWeekStart: '2026-12-05',
    anchorShiftNumber: 3,
    rotationEnabled: false,
  });
  const emp2 = makeEmployee({
    id: 'emp-xls-2',
    employeeCode: '602',
    name: 'خالد حسن',
    anchorWeekStart: '2026-12-05',
    anchorShiftNumber: 1,
    rotationEnabled: false,
  });

  const inBuf = makeSheetBuffer([
    ['Code', 'Date', 'Time'],
    ['601', '2026-12-05', '22:50'],
    ['602', '2026-12-05', '08:10'],
  ], 'xls');

  const outBuf = makeSheetBuffer([
    ['Code', 'Date', 'Time'],
    ['601', '2026-12-06', '08:05'],
    ['602', '2026-12-05', '18:00'],
  ], 'xls');

  const parsed = parseAttendanceBuffers([
    { name: 'in.xls', buffer: inBuf },
    { name: 'out.xls', buffer: outBuf },
  ]);
  assert.equal(parsed.length, 4);

  const result = processRawPunchesToAttendance(
    parsed,
    [emp1, emp2],
    initialShifts,
    [],
    defaultAttendanceRuleSettings
  );

  const rec601 = result.newRecordsGenerated.find((r) => r.employeeCode === '601');
  const rec602 = result.newRecordsGenerated.find((r) => r.employeeCode === '602');
  assert.ok(rec601);
  assert.equal(rec601!.date, '2026-12-05');
  assert.equal(rec601!.checkIn, '22:50');
  assert.equal(rec601!.checkOut, '08:05');
  assert.equal(rec601!.checkOutDate, '2026-12-06');
  assert.equal(rec601!.shiftNumber, 3);

  assert.ok(rec602);
  assert.equal(rec602!.date, '2026-12-05');
  assert.equal(rec602!.overtimeHours, 2); // 16:00 -> 18:00 = 2h OT

  // Monthly summary verification
  const summaries = computeMonthlyEmployeeSummaries(result.updatedAttendance, [emp1, emp2], '2026-12');
  const sum601 = summaries.find((s) => s.employeeCode === '601');
  const sum602 = summaries.find((s) => s.employeeCode === '602');
  assert.ok(sum601 && sum602);
  assert.equal(sum601!.attendanceDays, 1);
  assert.equal(sum602!.attendanceDays, 1);
  assert.equal(sum602!.totalRegularOvertimeHours, 2);
});
