import { onDocumentUpdated, onDocumentWritten } from "firebase-functions/v2/firestore";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
export { checkOrderCapacity } from "./checkOrderCapacity";
export { checkWaitlistPhone } from "./checkWaitlistPhone";
// Import HTTP function
import { confirmTableOrder } from "./confirmTableOrder";

// init admin
initializeApp();
const db = getFirestore();

// ──── Waitlist estimation helpers ────

type TimeSlot = "lunch" | "afternoon" | "dinner" | "other";
type PartySizeBucket = "small" | "medium" | "large";

function getTimeSlot(hour: number): TimeSlot {
  if (hour >= 11 && hour < 14) return "lunch";
  if (hour >= 14 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 21) return "dinner";
  return "other";
}

function getPartySizeBucket(size: number): PartySizeBucket {
  if (size <= 2) return "small";
  if (size <= 4) return "medium";
  return "large";
}

const COLD_START_DEFAULTS: Record<PartySizeBucket, number> = {
  small: 8,
  medium: 12,
  large: 18,
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface RecentSeating {
  seatedAt: Timestamp;
  waitMinutes: number;
  partySize: number;
  dayOfWeek: number;
  hourOfDay: number;
  responseMinutes?: number;
  queueDepthAtJoin?: number;
}

interface CurrentShift {
  startedAt: Timestamp;
  seatedCount: number;
  totalWaitMinutes: number;
  avgWaitMinutes: number;
  removedCount: number;
  attritionRate: number;
  totalResponseMinutes: number;
  responseCount: number;
  avgResponseMinutes: number;
}

interface PartySizeStats {
  totalWaitMinutes: number;
  count: number;
  avgWaitMinutes: number;
}

type QueueDepthBucket = "light" | "moderate" | "busy";

function getQueueDepthBucket(depth: number): QueueDepthBucket {
  if (depth <= 5) return "light";
  if (depth <= 15) return "moderate";
  return "busy";
}

interface QueueDepthStats {
  totalWaitMinutes: number;
  count: number;
  avgWaitMinutes: number;
}

interface HistoricalBucket {
  totalWaitMinutes: number;
  seatedCount: number;
  avgWaitMinutes: number;
  byPartySize: Record<PartySizeBucket, PartySizeStats>;
  byQueueDepth?: Record<QueueDepthBucket, QueueDepthStats>;
}

function roundTo5(n: number): number {
  return Math.round(n / 5) * 5;
}

function clampAndRound(n: number): number {
  return roundTo5(Math.min(180, Math.max(5, n)));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function computeEstimatedWait(
  position: number,
  partySize: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  currentData: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  historicalData: any,
  queueDepth?: number,
): { low: number; high: number } {
  const now = new Date();
  const dayOfWeek = now.getDay();
  const hour = now.getHours();
  const timeSlot = getTimeSlot(hour);
  const sizeBucket = getPartySizeBucket(partySize);
  const bucketKey = `${dayOfWeek}_${timeSlot}`;

  const totalSeated = historicalData?.totalSeated ?? 0;
  const isColdStart = totalSeated < 20;

  // 1. Historical average (prefer queue-depth-specific when available)
  let historicalAvg = COLD_START_DEFAULTS[sizeBucket];
  if (historicalData?.buckets?.[bucketKey]) {
    const bucket = historicalData.buckets[bucketKey] as HistoricalBucket;

    // Try queue-depth-specific average first
    let usedDepthBucket = false;
    if (queueDepth != null && bucket.byQueueDepth) {
      const depthBucket = getQueueDepthBucket(queueDepth);
      const depthStats = bucket.byQueueDepth[depthBucket];
      if (depthStats && depthStats.count >= 5) {
        historicalAvg = depthStats.avgWaitMinutes;
        usedDepthBucket = true;
      }
    }

    // Fall back to party-size or overall bucket average
    if (!usedDepthBucket) {
      const psStats = bucket.byPartySize?.[sizeBucket];
      if (psStats && psStats.count >= 5) {
        historicalAvg = psStats.avgWaitMinutes;
      } else if (bucket.seatedCount > 0) {
        historicalAvg = bucket.avgWaitMinutes;
      }
    }
  }

  // 2. Real-time signal
  const recentSeatings = (currentData?.recentSeatings ?? []) as RecentSeating[];
  const oneHourAgo = Date.now() - 60 * 60 * 1000;
  const recentInWindow = recentSeatings.filter((s) => {
    const ts = s.seatedAt?.toDate?.() ?? new Date(0);
    return ts.getTime() > oneHourAgo;
  });

  let realtimePerParty: number | null = null;
  if (recentInWindow.length >= 3) {
    // Throughput: time span / count gives avg time between seatings
    const times = recentInWindow.map((s) =>
      (s.seatedAt?.toDate?.() ?? new Date(0)).getTime()
    );
    const span = Math.max(...times) - Math.min(...times);
    if (recentInWindow.length > 1 && span > 0) {
      realtimePerParty = span / (recentInWindow.length - 1) / 60000; // min per party
    }
  }

  // 3. Blend based on shift maturity
  const shift = currentData?.currentShift as CurrentShift | undefined;
  let shiftMinutes = 0;
  if (shift?.startedAt?.toDate) {
    shiftMinutes = (Date.now() - shift.startedAt.toDate().getTime()) / 60000;
  }

  let histWeight: number;
  let rtWeight: number;
  if (shiftMinutes < 30) {
    histWeight = 0.7; rtWeight = 0.3;
  } else if (shiftMinutes < 120) {
    histWeight = 0.4; rtWeight = 0.6;
  } else {
    histWeight = 0.2; rtWeight = 0.8;
  }

  // 4. Attrition adjustment: reduce effective position when parties drop out
  let effectivePosition = position;
  if (shift && (shift.seatedCount + shift.removedCount) >= 5 && shift.attritionRate > 0) {
    effectivePosition = position * (1 - shift.attritionRate);
  }

  // 5. Compute blended estimate
  const histEstimate = historicalAvg * effectivePosition;
  let rtEstimate = histEstimate; // fallback
  if (realtimePerParty != null) {
    rtEstimate = realtimePerParty * effectivePosition;
  } else {
    // No real-time data — use historical only
    rtWeight = 0;
    histWeight = 1;
  }

  let estimate = histWeight * histEstimate + rtWeight * rtEstimate;

  // 6. Response lag overhead: add expected notification-to-seating delay
  const avgResponseMinutes = shift?.avgResponseMinutes ?? 0;
  if (avgResponseMinutes > 0 && effectivePosition > 1) {
    estimate += (effectivePosition - 1) * avgResponseMinutes;
  }

  // 7. Cold start blending
  if (isColdStart) {
    const defaultEstimate = COLD_START_DEFAULTS[sizeBucket] * position;
    estimate = 0.5 * defaultEstimate + 0.5 * estimate;
  }

  // 8. Compute range — wider when less data, narrower with more
  // With good real-time data: +/- 20%; cold start or sparse data: +/- 40%
  const spreadFactor = (isColdStart || realtimePerParty == null) ? 0.4 : 0.2;
  const low = clampAndRound(estimate * (1 - spreadFactor));
  const high = clampAndRound(estimate * (1 + spreadFactor));

  // Ensure low < high (they can be equal after rounding for short waits)
  return { low, high: Math.max(high, low) };
}

// Bird SMS secrets
const BIRD_API_KEY = defineSecret("BIRD_API_KEY");
const BIRD_WORKSPACE_ID = defineSecret("BIRD_WORKSPACE_ID");
const BIRD_CHANNEL_ID = defineSecret("BIRD_CHANNEL_ID");

// Export Gen-2 HTTP function
export { confirmTableOrder };

// Firestore Trigger (Gen-2)
export const createPrintJob = onDocumentUpdated(
  "tables/{tableDocId}",
  async (event) => {
    const beforeData = event.data?.before.data() || {};
    const afterData = event.data?.after.data() || {};

    if (!afterData.lastOrders) return;

    // Detect change
    if (JSON.stringify(beforeData.lastOrders) === JSON.stringify(afterData.lastOrders)) {
      return;
    }

    const lastOrder = afterData.lastOrders[afterData.lastOrders.length - 1];
    if (!lastOrder || !lastOrder.items) return;

    const items = lastOrder.items;

    const tableDocId = event.params.tableDocId as string;

    const restId = afterData.restaurantId || tableDocId.split("_")[0];
    const tableNumber = afterData.tableNumber || tableDocId.split("_")[1];

    // Fetch restaurant's printers config for multi-printer routing
    const restSnap = await db.collection("restaurants").doc(restId).get();
    const restData = restSnap.exists ? restSnap.data() : null;
    const printers = Array.isArray(restData?.printers) ? restData!.printers : [];

    const { createPrintJobBuffer } = await import("./printer.js");

    if (printers.length === 0) {
      // Legacy single-printer behavior
      const printBuffer = createPrintJobBuffer({ tableNumber, items });
      await db.collection("printJobs").add({
        restId,
        tableId: tableDocId,
        items,
        printBuffer,
        status: "pending",
        source: "diner",
        createdAt: FieldValue.serverTimestamp(),
      });
    } else {
      // Multi-printer: group items by category → printer
      const categoryToPrinter = new Map<string, { id: string; name: string }>();
      for (const printer of printers) {
        for (const catId of (printer.categoryIds || [])) {
          categoryToPrinter.set(catId, { id: printer.id, name: printer.name });
        }
      }
      const defaultPrinter = printers.find((p: any) => p.isDefault);

      // Look up categoryId for each item from menus collection
      const menuCol = db.collection(`restaurants/${restId}/menus`);
      const itemCategoryMap = new Map<string, string>();
      for (const item of items) {
        if (item.menuItemId) {
          const menuDoc = await menuCol.doc(item.menuItemId).get();
          if (menuDoc.exists) {
            const catId = menuDoc.data()?.categoryId;
            if (catId) itemCategoryMap.set(item.menuItemId, catId);
          }
        }
      }

      // Group items by target printer
      const groups = new Map<string, { printerId?: string; printerName?: string; items: any[] }>();
      for (const item of items) {
        const catId = itemCategoryMap.get(item.menuItemId);
        const target = catId ? categoryToPrinter.get(catId) : null;
        const printer = target || (defaultPrinter ? { id: defaultPrinter.id, name: defaultPrinter.name } : null);
        const key = printer?.id || "default";
        if (!groups.has(key)) {
          groups.set(key, {
            printerId: printer?.id,
            printerName: printer?.name,
            items: [],
          });
        }
        groups.get(key)!.items.push(item);
      }

      // Create one print job per printer group
      const promises = Array.from(groups.values()).map(async (group) => {
        const printBuffer = createPrintJobBuffer({
          tableNumber,
          items: group.items,
        });

        const jobData: Record<string, any> = {
          restId,
          tableId: tableDocId,
          items: group.items,
          printBuffer,
          status: "pending",
          source: "diner",
          createdAt: FieldValue.serverTimestamp(),
        };
        if (group.printerId) {
          jobData.printerId = group.printerId;
          jobData.printerName = group.printerName;
        }
        await db.collection("printJobs").add(jobData);
      });

      await Promise.all(promises);
    }

    return;
  }
);

// Recalculate waitlist positions whenever any entry changes
export const recalculateWaitlistPositions = onDocumentWritten(
  "restaurants/{restaurantId}/waitlist/{entryId}",
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();

    // Guard: skip if only position/estimatedWaitMinutes changed (prevent infinite loop)
    if (before && after) {
      const { position: _bPos, estimatedWaitMinutes: _bEst, ...beforeRest } = before;
      const { position: _aPos, estimatedWaitMinutes: _aEst, ...afterRest } = after;
      if (JSON.stringify(beforeRest) === JSON.stringify(afterRest)) {
        return;
      }
    }

    const restaurantId = event.params.restaurantId as string;
    const waitlistRef = db
      .collection("restaurants")
      .doc(restaurantId)
      .collection("waitlist");

    // Query all active entries ordered by creation time
    const activeSnapshot = await waitlistRef
      .where("status", "in", ["waiting", "notified"])
      .orderBy("createdAt", "asc")
      .get();

    // Read stats docs for estimation (2 reads)
    const statsRef = db
      .collection("restaurants")
      .doc(restaurantId)
      .collection("waitlistStats");
    const [currentSnap, historicalSnap] = await Promise.all([
      statsRef.doc("current").get(),
      statsRef.doc("historical").get(),
    ]);
    const currentData = currentSnap.exists ? currentSnap.data() : null;
    const historicalData = historicalSnap.exists ? historicalSnap.data() : null;

    const batch = db.batch();
    const activeCount = activeSnapshot.docs.length;

    // Assign 1-indexed positions and estimated wait range to active entries
    activeSnapshot.docs.forEach((docSnap, index) => {
      const position = index + 1;
      const data = docSnap.data();
      const partySize = data.partySize ?? 1;
      const entryQueueDepth = data.queueDepthAtJoin ?? null;
      const range = computeEstimatedWait(
        position, partySize, currentData, historicalData,
        entryQueueDepth ?? activeCount,
      );

      // Set queueDepthAtJoin once for new entries (when null)
      const updates: Record<string, unknown> = {
        position,
        estimatedWaitMinutes: { low: range.low, high: range.high },
      };
      if (entryQueueDepth == null) {
        updates.queueDepthAtJoin = activeCount;
      }

      batch.update(docSnap.ref, updates);
    });

    // If an entry just became inactive, clear its position and estimate
    if (after && !["waiting", "notified"].includes(after.status)) {
      const entryRef = waitlistRef.doc(event.params.entryId as string);
      batch.update(entryRef, { position: null, estimatedWaitMinutes: null });
    }

    await batch.commit();
  }
);

// Update waitlist stats when a party is seated, no_show, or cancelled
export const updateWaitlistStats = onDocumentUpdated(
  "restaurants/{restaurantId}/waitlist/{entryId}",
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    const newStatus = after.status as string;
    const oldStatus = before.status as string;

    // Only fire on terminal status transitions
    const terminalStatuses = ["seated", "no_show", "cancelled"];
    if (oldStatus === newStatus || !terminalStatuses.includes(newStatus)) return;
    if (terminalStatuses.includes(oldStatus)) return; // already terminal

    const restaurantId = event.params.restaurantId as string;
    const isSeated = newStatus === "seated";
    const isRemoved = newStatus === "no_show" || newStatus === "cancelled";

    const statsRef = db
      .collection("restaurants")
      .doc(restaurantId)
      .collection("waitlistStats");

    // For seated transitions, compute wait time and response lag
    let waitMinutes = 0;
    let responseMinutes: number | undefined;
    let partySize = (after.partySize as number) ?? 1;
    let dayOfWeek = new Date().getDay();
    let hourOfDay = new Date().getHours();
    let timeSlot = getTimeSlot(hourOfDay);
    let sizeBucket = getPartySizeBucket(partySize);
    let bucketKey = `${dayOfWeek}_${timeSlot}`;
    const queueDepthAtJoin = (after.queueDepthAtJoin as number) ?? undefined;

    if (isSeated) {
      const createdAt = after.createdAt as Timestamp | undefined;
      const seatedAt = after.seatedAt as Timestamp | undefined;
      if (!createdAt || !seatedAt) return;

      waitMinutes = Math.max(
        0,
        (seatedAt.toDate().getTime() - createdAt.toDate().getTime()) / 60000
      );
      partySize = (after.partySize as number) ?? 1;
      const seatedDate = seatedAt.toDate();
      dayOfWeek = seatedDate.getDay();
      hourOfDay = seatedDate.getHours();
      timeSlot = getTimeSlot(hourOfDay);
      sizeBucket = getPartySizeBucket(partySize);
      bucketKey = `${dayOfWeek}_${timeSlot}`;

      // Signal 1: Notification-to-Seating Response Lag
      const notifiedAt = after.notifiedAt as Timestamp | undefined;
      if (notifiedAt) {
        responseMinutes = Math.max(
          0,
          (seatedAt.toDate().getTime() - notifiedAt.toDate().getTime()) / 60000
        );
      }
    }

    // Update current stats doc
    const currentRef = statsRef.doc("current");
    await db.runTransaction(async (tx) => {
      const currentSnap = await tx.get(currentRef);
      const data = currentSnap.exists ? currentSnap.data()! : {};

      // Current shift: reset if >60 min of inactivity
      let shift = data.currentShift as CurrentShift | undefined;
      const lastUpdate = data.updatedAt as Timestamp | undefined;
      const inactiveGap = lastUpdate
        ? (Date.now() - lastUpdate.toDate().getTime()) / 60000
        : 999;

      const newShiftDefaults: CurrentShift = {
        startedAt: after.seatedAt ?? Timestamp.now(),
        seatedCount: 0,
        totalWaitMinutes: 0,
        avgWaitMinutes: 0,
        removedCount: 0,
        attritionRate: 0,
        totalResponseMinutes: 0,
        responseCount: 0,
        avgResponseMinutes: 0,
      };

      if (!shift || inactiveGap > 60) {
        shift = { ...newShiftDefaults };
      }

      // Ensure new fields exist on legacy shift data
      shift.removedCount = shift.removedCount ?? 0;
      shift.attritionRate = shift.attritionRate ?? 0;
      shift.totalResponseMinutes = shift.totalResponseMinutes ?? 0;
      shift.responseCount = shift.responseCount ?? 0;
      shift.avgResponseMinutes = shift.avgResponseMinutes ?? 0;

      if (isSeated) {
        shift.seatedCount += 1;
        shift.totalWaitMinutes += waitMinutes;
        shift.avgWaitMinutes = shift.totalWaitMinutes / shift.seatedCount;

        // Update response lag rolling average
        if (responseMinutes != null) {
          shift.totalResponseMinutes += responseMinutes;
          shift.responseCount += 1;
          shift.avgResponseMinutes = shift.totalResponseMinutes / shift.responseCount;
        }
      }

      if (isRemoved) {
        shift.removedCount += 1;
      }

      // Recompute attrition rate
      const totalResolved = shift.seatedCount + shift.removedCount;
      shift.attritionRate = totalResolved > 0 ? shift.removedCount / totalResolved : 0;

      const updates: Record<string, unknown> = {
        currentShift: shift,
        updatedAt: FieldValue.serverTimestamp(),
      };

      // Only update recentSeatings for seated transitions
      if (isSeated) {
        const recentSeatings = (data.recentSeatings ?? []) as RecentSeating[];
        const seatingEntry: RecentSeating = {
          seatedAt: after.seatedAt,
          waitMinutes,
          partySize,
          dayOfWeek,
          hourOfDay,
        };
        if (responseMinutes != null) seatingEntry.responseMinutes = responseMinutes;
        if (queueDepthAtJoin != null) seatingEntry.queueDepthAtJoin = queueDepthAtJoin;

        recentSeatings.push(seatingEntry);
        while (recentSeatings.length > 20) recentSeatings.shift();
        updates.recentSeatings = recentSeatings;
      }

      tx.set(currentRef, updates, { merge: true });
    });

    // Update historical stats doc (only for seated transitions)
    if (isSeated) {
      const historicalRef = statsRef.doc("historical");
      await db.runTransaction(async (tx) => {
        const histSnap = await tx.get(historicalRef);
        const data = histSnap.exists ? histSnap.data()! : {};

        const buckets = (data.buckets ?? {}) as Record<string, HistoricalBucket>;
        const totalSeated = ((data.totalSeated as number) ?? 0) + 1;

        if (!buckets[bucketKey]) {
          buckets[bucketKey] = {
            totalWaitMinutes: 0,
            seatedCount: 0,
            avgWaitMinutes: 0,
            byPartySize: {
              small: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
              medium: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
              large: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
            },
          };
        }

        const bucket = buckets[bucketKey];

        // Outlier clamping: if we have enough data, clamp to 2.5x avg
        let clampedWait = waitMinutes;
        if (bucket.seatedCount >= 5 && bucket.avgWaitMinutes > 0) {
          const maxWait = bucket.avgWaitMinutes * 2.5;
          clampedWait = Math.min(waitMinutes, maxWait);
        }

        // Update overall bucket
        bucket.totalWaitMinutes += clampedWait;
        bucket.seatedCount += 1;
        bucket.avgWaitMinutes = bucket.totalWaitMinutes / bucket.seatedCount;

        // Update party size bucket
        if (!bucket.byPartySize[sizeBucket]) {
          bucket.byPartySize[sizeBucket] = {
            totalWaitMinutes: 0,
            count: 0,
            avgWaitMinutes: 0,
          };
        }
        const ps = bucket.byPartySize[sizeBucket];
        ps.totalWaitMinutes += clampedWait;
        ps.count += 1;
        ps.avgWaitMinutes = ps.totalWaitMinutes / ps.count;

        // Signal 3: Queue depth sub-buckets
        if (queueDepthAtJoin != null) {
          if (!bucket.byQueueDepth) {
            bucket.byQueueDepth = {
              light: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
              moderate: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
              busy: { totalWaitMinutes: 0, count: 0, avgWaitMinutes: 0 },
            };
          }
          const depthBucket = getQueueDepthBucket(queueDepthAtJoin);
          if (!bucket.byQueueDepth[depthBucket]) {
            bucket.byQueueDepth[depthBucket] = {
              totalWaitMinutes: 0,
              count: 0,
              avgWaitMinutes: 0,
            };
          }
          const qd = bucket.byQueueDepth[depthBucket];
          qd.totalWaitMinutes += clampedWait;
          qd.count += 1;
          qd.avgWaitMinutes = qd.totalWaitMinutes / qd.count;
        }

        tx.set(historicalRef, {
          buckets,
          totalSeated,
          lastUpdatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      });

      console.log(
        `[updateWaitlistStats] Recorded seating: ${waitMinutes.toFixed(1)}min, ` +
        `party=${partySize}, bucket=${bucketKey}, size=${sizeBucket}` +
        (responseMinutes != null ? `, response=${responseMinutes.toFixed(1)}min` : "") +
        (queueDepthAtJoin != null ? `, queueDepth=${queueDepthAtJoin}` : "")
      );
    } else {
      console.log(
        `[updateWaitlistStats] Recorded ${newStatus}: party=${partySize}`
      );
    }
  }
);

// Send SMS via Bird when a waitlist entry is notified
export const sendWaitlistNotification = onDocumentUpdated(
  {
    document: "restaurants/{restaurantId}/waitlist/{entryId}",
    secrets: [BIRD_API_KEY, BIRD_WORKSPACE_ID, BIRD_CHANNEL_ID],
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    console.log("[sendWaitlistNotification] Triggered.", {
      beforeStatus: before?.status,
      afterStatus: after?.status,
      phone: after?.phone,
    });
    if (!before || !after) return;

    // Fire when status is set to "notified" (including re-notifications)
    if (after.status !== "notified") return;

    const phone = after.phone as string | undefined;
    if (!phone) {
      console.warn("[sendWaitlistNotification] No phone number on entry, skipping SMS.");
      return;
    }

    // Convert formatted phone "(215) 555 - 4884" → "+12155554884"
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 10) {
      console.warn("[sendWaitlistNotification] Phone number too short:", phone);
      return;
    }
    const e164 = `+1${digits.slice(-10)}`;

    const restaurantId = event.params.restaurantId as string;

    // Fetch restaurant name
    let restaurantName = "The restaurant";
    try {
      const restaurantDoc = await db.collection("restaurants").doc(restaurantId).get();
      if (restaurantDoc.exists) {
        restaurantName = restaurantDoc.data()?.name || restaurantName;
      }
    } catch (err) {
      console.warn("[sendWaitlistNotification] Failed to fetch restaurant name:", err);
    }

    const workspaceId = BIRD_WORKSPACE_ID.value();
    const channelId = BIRD_CHANNEL_ID.value();
    const apiKey = BIRD_API_KEY.value();

    const notifyReason = after.notifyReason as string | undefined;
    const messageBody = (notifyReason === "check_in" || notifyReason === "see_host")
      ? `${restaurantName}: Time to check in! Please see the host.`
      : `${restaurantName}: Your table is ready! Please see the host to be seated.`;
    console.log("[sendWaitlistNotification] Sending SMS to", e164, "via Bird.");

    try {
      const response = await fetch(
        `https://api.bird.com/workspaces/${workspaceId}/channels/${channelId}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `AccessKey ${apiKey}`,
          },
          body: JSON.stringify({
            receiver: {
              contacts: [
                {
                  identifierValue: e164,
                },
              ],
            },
            body: {
              type: "text",
              text: {
                text: messageBody,
              },
            },
          }),
        }
      );

      if (!response.ok) {
        const errorText = await response.text();
        console.error("[sendWaitlistNotification] Bird API error:", response.status, errorText);
      }
    } catch (err) {
      console.error("[sendWaitlistNotification] Failed to send SMS:", err);
    }
  }
);
