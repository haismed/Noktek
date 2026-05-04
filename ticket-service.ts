'use client';

import { db } from "@/lib/firebase";
import { 
  collection, 
  doc, 
  getDoc, 
  setDoc, 
  updateDoc, 
  increment, 
  serverTimestamp, 
  runTransaction, 
  query, 
  where, 
  orderBy, 
  limit,
  onSnapshot
} from "firebase/firestore";

/**
 * خوارزمية حساب الحد الأقصى للتذاكر (نظام الموجة)
 * يتذبذب من 10 إلى 1 ثم يعود صعوداً
 */
export function calculateGlobalTicketLimit(productSequence: number): number {
  const cycle = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  return cycle[productSequence % cycle.length];
}

/**
 * حساب حد المستخدم الخاص مع مراعاة قيود الفوز
 */
export function calculateUserSpecificLimit(
  productSequence: number, 
  lastWinSequence: number | null, 
  baseLimit: number
): number {
  if (lastWinSequence === null) return baseLimit;

  const diff = productSequence - lastWinSequence;

  // 1. حرمان لـ 5 منتجات موالية
  if (diff <= 5) return 0;

  // 2. تصاعد تدريجي بعد المنتج الخامس (1 في السادس، 2 في السابع...)
  const rampUpLimit = diff - 5;
  
  // الحد النهائي هو الأقل بين (الموجة العامة) و (التصاعد الخاص بالفائز)
  return Math.min(baseLimit, rampUpLimit);
}

/**
 * شراء تذاكر لمنتج معين
 */
export async function buyProductTickets(userId: string, productId: string, count: number) {
  const userRef = doc(db, "users", userId);
  const productRef = doc(db, "products", productId);
  const statsRef = doc(db, "platform", "stats");

  return await runTransaction(db, async (t) => {
    const userSnap = await t.get(userRef);
    const prodSnap = await t.get(productRef);
    const statsSnap = await t.get(statsRef);

    if (!userSnap.exists() || !prodSnap.exists()) throw new Error("البيانات غير موجودة");

    const userData = userSnap.data();
    const prodData = prodSnap.data();
    const stats = statsSnap.data() || { ticketProductCount: 0 };

    if (prodData.status !== 'active' || prodData.saleType !== 'tickets') {
      throw new Error("هذا المنتج غير متاح للبيع بالتذاكر حالياً");
    }

    // حساب الحدود
    const productSeq = prodData.sequenceNumber || 0;
    const baseLimit = calculateGlobalTicketLimit(productSeq);
    const userLimit = calculateUserSpecificLimit(productSeq, userData.lastTicketWinSequence || null, baseLimit);

    const currentOwned = (prodData.participants?.[userId] || 0);
    if (currentOwned + count > userLimit) {
      throw new Error(`تجاوزت الحد المسموح لك حالياً (${userLimit} تذاكر)`);
    }

    const totalCost = prodData.ticketPrice * count;
    if ((userData.storeWallet || 0) < totalCost) {
      throw new Error("رصيد محفظة المتجر غير كافي");
    }

    if (prodData.soldTickets + count > 120) {
      throw new Error(`متبقي فقط ${120 - prodData.soldTickets} تذكرة`);
    }

    // تنفيذ العملية
    t.update(userRef, {
      storeWallet: increment(-totalCost),
      totalSpent: increment(totalCost),
      spentPointsThisCycle: increment(totalCost) // تتبع الاستهلاك لعمولة الـ 5%
    });

    const newSoldTickets = prodData.soldTickets + count;
    const participants = { ...prodData.participants } || {};
    participants[userId] = (participants[userId] || 0) + count;

    t.update(productRef, {
      soldTickets: newSoldTickets,
      participants: participants,
      updatedAt: serverTimestamp()
    });

    // إذا اكتملت الـ 120 تذكرة، نقوم بالسحب
    if (newSoldTickets >= 120) {
      await drawWinner(t, productRef, participants, productSeq);
    }

    return { success: true };
  });
}

/**
 * السحب العشوائي للفائز
 */
async function drawWinner(t: any, productRef: any, participants: any, sequence: number) {
  const pool: string[] = [];
  for (const [uid, count] of Object.entries(participants)) {
    for (let i = 0; i < (count as number); i++) {
      pool.push(uid);
    }
  }

  // خلط عشوائي واختيار فائز
  const winnerId = pool[Math.floor(Math.random() * pool.length)];
  const winnerRef = doc(db, "users", winnerId);

  t.update(productRef, {
    status: 'completed',
    winnerId: winnerId,
    completedAt: serverTimestamp()
  });

  t.update(winnerRef, {
    lastTicketWinSequence: sequence,
    "stats.winsCount": increment(1)
  });

  // إرسال إشعار للفائز
  const notifRef = doc(collection(db, "notifications"));
  t.set(notifRef, {
    userId: winnerId,
    type: 'ticket_win',
    title: 'تهانينا! لقد فزت 🎊',
    message: `لقد وقع عليك الاختيار للفوز بالمنتج في سحب التذاكر.`,
    createdAt: serverTimestamp(),
    read: false
  });
}

/**
 * مراقبة منتجات التذاكر النشطة
 * تم إصلاح خطأ الفهرس عبر الترتيب اليدوي في الطرف العميل
 */
export function subscribeToTicketProducts(callback: (products: any[]) => void) {
  const q = query(
    collection(db, "products"),
    where("saleType", "==", "tickets"),
    where("status", "==", "active")
  );

  return onSnapshot(q, (snap) => {
    let data = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    
    // ترتيب يدوي لتجنب الحاجة لفهرس مركب (Composite Index)
    data.sort((a: any, b: any) => {
      const timeA = a.createdAt?.seconds || 0;
      const timeB = b.createdAt?.seconds || 0;
      return timeB - timeA;
    });

    callback(data);
  });
}
