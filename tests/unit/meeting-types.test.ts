import { describe, expect, it } from "vitest";
import { z } from "zod";
import { meetingCreateSchema } from "@/lib/validations";
import {
  MEETING_TYPES,
  MEETING_TYPE_OPTIONS,
  TYPE_FA,
  isAutoApproveMeetingType,
  isSoloMeetingType,
} from "@/lib";

describe("solo and online meeting types", () => {
  it("includes SOLO and ONLINE in the catalog", () => {
    expect(MEETING_TYPES).toContain("SOLO");
    expect(MEETING_TYPES).toContain("ONLINE");
    expect(TYPE_FA.SOLO).toBe("رزرو تکی");
    expect(TYPE_FA.ONLINE).toBe("آنلاین");
    expect(TYPE_FA.GROUP).toBe("تیمی");
    expect(TYPE_FA.ONE_ON_ONE).toBe("فردی");
  });

  it("selectable options are exactly the 6 standard types", async () => {
    const { MEETING_TYPE_OPTIONS } = await import("@/lib");
    expect([...MEETING_TYPE_OPTIONS]).toEqual([
      "INTERNAL", "EXTERNAL", "GROUP", "ONE_ON_ONE", "INTERVIEW", "ONLINE",
    ]);
  });

  it("treats SOLO and ONLINE as invite-less types", () => {
    expect(isSoloMeetingType("SOLO")).toBe(true);
    expect(isSoloMeetingType("ONLINE")).toBe(true);
    expect(isSoloMeetingType("INTERNAL")).toBe(false);
    expect(isSoloMeetingType("ONE_ON_ONE")).toBe(false);
  });

  it("auto-approves internal, solo and online", () => {
    expect(isAutoApproveMeetingType("INTERNAL")).toBe(true);
    expect(isAutoApproveMeetingType("SOLO")).toBe(true);
    expect(isAutoApproveMeetingType("ONLINE")).toBe(true);
    expect(isAutoApproveMeetingType("CLIENT")).toBe(false);
  });

  it("every selectable type has its Persian label and no extra option exists", () => {
    const labels = MEETING_TYPE_OPTIONS.map((t) => TYPE_FA[t]);
    expect(labels).toEqual(["داخلی", "خارجی", "تیمی", "فردی", "مصاحبه", "آنلاین"]);
    // مقادیر قدیمی برای «نمایش» رکوردهای پیشین حفظ شده‌اند — اما قابل انتخاب نیستند
    for (const legacy of ["CLIENT", "QUICK", "SOLO"]) {
      expect(TYPE_FA[legacy]).toBeTruthy();
      expect(MEETING_TYPE_OPTIONS).not.toContain(legacy);
    }
    // چیزی خارج از این ۶ نوع در فرم ارسال نمی‌شود
    expect(MEETING_TYPE_OPTIONS).not.toContain("CROSS_TEAM");
  });

  it("rejects values outside the catalog on create (CROSS_TEAM / unknown)", () => {
    const base = {
      title: "جلسه",
      branchId: "cmb0branch0000000000000000",
      roomId: "cmr0room000000000000000000",
      startAt: "2038-01-01T08:00:00.000Z",
      endAt: "2038-01-01T08:30:00.000Z",
      status: "CONFIRMED",
    };
    for (const t of ["INTERNAL", "EXTERNAL", "GROUP", "ONE_ON_ONE", "INTERVIEW", "ONLINE"]) {
      expect(meetingCreateSchema.safeParse({ ...base, meetingType: t }).success).toBe(true);
    }
    for (const t of ["CROSS_TEAM", "FOO", ""]) {
      expect(meetingCreateSchema.safeParse({ ...base, meetingType: t }).success).toBe(false);
    }
  });

  it("the shared option list drives request-side enums too (CROSS_TEAM is not selectable)", () => {
    const E = z.enum(MEETING_TYPE_OPTIONS);
    for (const t of MEETING_TYPE_OPTIONS) expect(E.safeParse(t).success).toBe(true);
    expect(E.safeParse("CROSS_TEAM").success).toBe(false);
  });

  it("accepts SOLO and ONLINE on create payload", () => {
    const base = {
      title: "رزرو اتاق",
      branchId: "branch-niavaran",
      startAt: "2030-06-01T06:30:00.000Z",
      endAt: "2030-06-01T07:00:00.000Z",
      participantIds: [],
    };
    expect(meetingCreateSchema.parse({ ...base, meetingType: "SOLO" }).meetingType).toBe("SOLO");
    expect(meetingCreateSchema.parse({ ...base, meetingType: "ONLINE" }).meetingType).toBe("ONLINE");
    const inPerson = meetingCreateSchema.parse({ ...base, meetingType: "INTERNAL" });
    expect(inPerson.videoUrl ?? null).toBeNull();
  });
});
