import {
  canSavePhaseTwo,
  validPhaseTwoItems,
} from "../../../lib/phase-two.mjs";
import { readJsonObject } from "../../../lib/request-security.mjs";
import { enforceBudget, serviceDatabase } from "../../../lib/budgets";
import type { NextRequest } from "next/server";
import {
  authorized,
  failure,
  sameOrigin,
  mediaReference,
} from "../../../lib/server";
import {
  latestCheckin,
  participantDay,
  PHASE_TWO_START_DAY,
  PROGRAM_LAST_DAY,
  dateInZone,
} from "../../../lib/program.mjs";
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  try {
    const { db, user, membership: m } = await authorized(req);
    await enforceBudget(req, user.id, "read");
    const today = participantDay(m.started_at, m.timezone);
    const results = await Promise.all([
      db.from("cohorts").select("*").eq("id", m.cohort_id).single(),
      m.role === "admin"
        ? db
            .from("experiences")
            .select("*")
            .eq("cohort_id", m.cohort_id)
            .order("day")
        : db
            .from("experiences")
            .select("*")
            .eq("cohort_id", m.cohort_id)
            .eq("published", true)
            .lte("day", today)
            .order("day"),
      db
        .from("checkins")
        .select("*")
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id),
      db
        .from("private_notes")
        .select("day,notes")
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id),
      db
        .from("reviews")
        .select("week,reflection")
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id),
      db
        .from("feedback")
        .select("answers")
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id)
        .maybeSingle(),
      db
        .from("checkin_entries")
        .select("id,day,mood,energy,sleep,notes,created_at")
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id)
        .order("created_at", { ascending: false }),
      today >= PHASE_TWO_START_DAY
        ? db
            .from("phase_two_checks")
            .select("day,items")
            .eq("user_id", user.id)
            .eq("cohort_id", m.cohort_id)
        : Promise.resolve({ data: [], error: null }),
    ]);
    for (const r of results)
      if (r.error)
        throw Error("Could not load program data. Check database setup.");
    const cohort = results[0].data!;
    const notes = results[3].data || [];
    let participants: unknown[] = [];
    if (m.role === "admin") {
      const { data: members, error: me } = await db
        .from("memberships")
        .select("user_id,display_name,started_at,timezone")
        .eq("cohort_id", m.cohort_id)
        .eq("role", "participant");
      const { data: entries, error: ce } = await db.rpc("cohort_progress", {
        cohort: m.cohort_id,
      });
      if (me || ce) throw Error("Could not load cohort progress.");
      const scores = (entries || []) as {
        user_id: string;
        mood: number;
        energy: number;
        sleep: number;
        day: number;
        status: string;
        updated_at: string | null;
      }[];
      participants = (members || []).map((person) => {
        const rows = scores.filter((e) => e.user_id === person.user_id);
        const latest = latestCheckin(rows);
        return {
          latestAt: latest?.updated_at || null,
          latestStatus: latest?.status || null,
          name: person.display_name || person.user_id,
          day: participantDay(person.started_at, person.timezone),
          count: rows.length,
          completed: rows.filter((r) => r.status === "completed").length,
          mood: latest?.mood ?? null,
          energy: latest?.energy ?? null,
          sleep: latest?.sleep ?? null,
        };
      });
    }
    return Response.json({
      role: m.role,
      cohortId: m.cohort_id,
      participants,
      store: {
        phaseTwoChecks: results[7].data || [],
        settings: {
          start: dateInZone(new Date(m.started_at), m.timezone),
          startedAt: m.started_at,
          timezone: m.timezone,
          meeting: cohort.meeting_url || "",
          meetingTime: cohort.meeting_time || "",
          diet: cohort.diet_plan || "",
        },
        experiences: results[1].data,
        checkins: (results[2].data || []).map((c) => ({
          ...c,
          notes: notes.find((n) => n.day === c.day)?.notes || "",
        })),
        reviews: Object.fromEntries(
          (results[4].data || []).map((r) => [String(r.week), r.reflection]),
        ),
        feedback: results[5].data?.answers,
        checkinEntries: results[6].data || [],
      },
    });
  } catch (e) {
    return failure(e);
  }
}
export async function POST(req: NextRequest) {
  try {
    if (!sameOrigin(req))
      return Response.json({ error: "Invalid origin." }, { status: 403 });
    const { db, user, membership: m } = await authorized(req);
    await enforceBudget(req, user.id, "write");
    const { action, payload: p } = await readJsonObject(req, 40000);
    if (
      typeof action !== "string" ||
      !p ||
      typeof p !== "object" ||
      Array.isArray(p)
    )
      throw Error("Invalid request.");
    let error;
    if (action === "checkin" || action === "checkinEntry") {
      const today = participantDay(m.started_at, m.timezone);
      if (
        !Number.isInteger(p.day) ||
        p.day < 1 ||
        p.day > 31 ||
        p.day > today ||
        today > 31
      )
        throw Error("This program day is not available for check-ins.");
      if (
        ![p.mood, p.energy].every(
          (n) => Number.isInteger(n) && n >= 1 && n <= 5,
        ) ||
        !Number.isFinite(p.sleep) ||
        p.sleep < 0 ||
        p.sleep > 24 ||
        typeof p.notes !== "string" ||
        p.notes.length > 2000 ||
        !Array.isArray(p.habits) ||
        p.habits.length > 20 ||
        p.habits.some((h: unknown) => typeof h !== "string" || h.length > 60) ||
        ![
          "not recorded",
          "completed",
          "partially completed",
          "skipped",
        ].includes(p.status) ||
        typeof p.diet !== "boolean"
      )
        throw Error("Check your check-in values.");
      ({ error } = await db.rpc(
        action === "checkinEntry" ? "save_checkin_entry" : "save_checkin",
        {
          cohort: m.cohort_id,
          program_day: p.day,
          mood_score: p.mood,
          energy_score: p.energy,
          sleep_hours: p.sleep,
          habit_names: p.habits,
          response_status: p.status,
          diet_followed: p.diet,
          private_note: p.notes,
        },
      ));
    } else if (action === "phaseTwoChecklist") {
      if (
        !canSavePhaseTwo(p.day, participantDay(m.started_at, m.timezone)) ||
        !validPhaseTwoItems(p.items)
      )
        throw Error(
          "Phase 2 checklist is not available or contains invalid values.",
        );
      ({ error } = await db.from("phase_two_checks").upsert(
        {
          user_id: user.id,
          cohort_id: m.cohort_id,
          day: p.day,
          items: p.items,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,cohort_id,day" },
      ));
    } else if (action === "timezone") {
      if (typeof p.timezone !== "string" || p.timezone.length > 100)
        throw Error("Invalid timezone.");
      try {
        new Intl.DateTimeFormat("en", { timeZone: p.timezone }).format();
      } catch {
        throw Error("Select a valid timezone.");
      }
      ({ error } = await db
        .from("memberships")
        .update({ timezone: p.timezone })
        .eq("user_id", user.id)
        .eq("cohort_id", m.cohort_id));
    } else if (action === "experience") {
      if (m.role !== "admin") throw Error("Admin access required.");
      if (
        !Number.isInteger(p.day) ||
        p.day < 1 ||
        p.day > PROGRAM_LAST_DAY ||
        typeof p.published !== "boolean"
      )
        throw Error("Invalid experience.");
      for (const k of [
        "title",
        "subtitle",
        "instructions",
        "needs",
        "why",
        "callout",
        "video",
        "transcript",
        "infographic",
        "alt",
      ])
        if (typeof p[k] !== "string" || p[k].length > 10000)
          throw Error("Invalid experience content.");
      if (
        !p.title.trim() ||
        !mediaReference(p.video) ||
        !mediaReference(p.infographic)
      )
        throw Error("Add a title and valid HTTPS media links.");
      if (p.published && p.infographic && !p.alt.trim())
        throw Error("Add an infographic description before publishing.");
      const fields = Object.fromEntries(
        [
          "day",
          "title",
          "subtitle",
          "instructions",
          "needs",
          "why",
          "callout",
          "video",
          "transcript",
          "infographic",
          "alt",
          "published",
        ].map((k) => [k, p[k]]),
      );
      ({ error } = await db
        .from("experiences")
        .upsert(
          { ...fields, cohort_id: m.cohort_id },
          { onConflict: "cohort_id,day" },
        ));
    } else if (action === "settings") {
      if (m.role !== "admin") throw Error("Admin access required.");
      if (
        typeof p.diet !== "string" ||
        p.diet.length > 10000 ||
        typeof p.meeting !== "string" ||
        p.meeting.length > 2000 ||
        (p.meeting && !/^https:\/\//.test(p.meeting))
      )
        throw Error("Check the diet plan and HTTPS meeting link.");
      const meetingTime = p.meetingTime
        ? new Date(p.meetingTime).toISOString()
        : null;
      ({ error } = await db
        .from("cohorts")
        .update({
          meeting_url: p.meeting,
          meeting_time: meetingTime,
          diet_plan: p.diet,
        })
        .eq("id", m.cohort_id));
    } else if (action === "feedback") {
      if (participantDay(m.started_at, m.timezone) < 29)
        throw Error("Closing feedback opens on day 29.");
      if (
        !Number.isInteger(p.rating) ||
        p.rating < 1 ||
        p.rating > 5 ||
        ["useful", "ease", "changes", "improve"].some(
          (k) => typeof p[k] !== "string" || p[k].length > 2000,
        )
      )
        throw Error("Invalid feedback.");
      ({ error } = await db.from("feedback").upsert(
        {
          user_id: user.id,
          cohort_id: m.cohort_id,
          answers: {
            rating: p.rating,
            useful: p.useful,
            ease: p.ease,
            changes: p.changes,
            improve: p.improve,
          },
        },
        { onConflict: "user_id,cohort_id" },
      ));
    } else if (action === "retryReviews") {
      if (m.role !== "admin") throw Error("Admin access required.");
      if (process.env.AI_REVIEWS_ENABLED !== "true")
        throw Error("Security services unavailable.");
      await enforceBudget(req, user.id, "retry");
      const service = serviceDatabase();
      ({ error } = await service
        .from("reviews")
        .update({ status: "pending", updated_at: "1970-01-01T00:00:00Z" })
        .eq("cohort_id", m.cohort_id)
        .eq("status", "failed"));
    } else throw Error("Unknown action.");
    if (error) throw Error("Could not save. Check database permissions.");
    return Response.json({ ok: true });
  } catch (e) {
    return failure(e);
  }
}
