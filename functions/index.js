"use strict";

// もの×しべ Cloud Functions (2nd gen)
//
// すべての書き込みと SNS リンクの開示判定はここで行う。
// ブラウザからは Firestore / Storage へ直接書き込めない
// (firestore.rules / storage.rules で拒否)。
// SNS リンクは private_contacts にだけ保存し、公開ドキュメントには含めない。

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");
const crypto = require("crypto");

const {
  POST_TTL_MS,
  CHAIN_TTL_MS,
  CHAIN_MAX,
  CONTACT_KEEP_MS,
  generateCode,
  hashCode,
  hashKey,
  cleanText,
  isValidCategory,
  isValidSnsUrl,
  parsePhotoDataUrl,
  photoExtension,
  isChainEnded,
  toMillis,
  chainCounterpartPositions,
} = require("./lib");

setGlobalOptions({ region: "asia-northeast1", maxInstances: 10 });

admin.initializeApp();
const db = admin.firestore();
const bucket = admin.storage().bucket();

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];

// ---------------------------------------------------------------- helpers

function ts(ms) {
  return admin.firestore.Timestamp.fromMillis(ms);
}

function clientIp(request) {
  return (
    (request.rawRequest && request.rawRequest.ip) ||
    (request.rawRequest &&
      request.rawRequest.headers &&
      request.rawRequest.headers["x-forwarded-for"]) ||
    "unknown"
  );
}

/**
 * 試行回数制限。管理コードの総当たりと投稿スパムを防ぐ。
 * IP はハッシュ化して保存する。
 */
async function enforceRateLimit(request, action, max, windowMs) {
  const key = hashKey(`${action}:${clientIp(request)}`);
  const ref = db.collection("rate_limits").doc(key);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || now - data.windowStart >= windowMs) {
      tx.set(ref, { action, count: 1, windowStart: now });
      return;
    }
    if (data.count >= max) {
      throw new HttpsError(
        "resource-exhausted",
        "試行回数が多すぎます。しばらく時間をおいてからお試しください。"
      );
    }
    tx.update(ref, { count: data.count + 1 });
  });
}

function requireText(value, maxLength, label) {
  const text = cleanText(value, maxLength);
  if (!text) {
    throw new HttpsError("invalid-argument", `${label}を入力してください。`);
  }
  return text;
}

function requireSnsUrl(value) {
  const snsUrl = cleanText(value, 500);
  if (!isValidSnsUrl(snsUrl)) {
    throw new HttpsError(
      "invalid-argument",
      "連絡用SNSリンクを https:// から始まるURLで入力してください。"
    );
  }
  return snsUrl;
}

function requireCategory(value) {
  const category = cleanText(value, 50);
  if (!isValidCategory(category)) {
    throw new HttpsError("invalid-argument", "カテゴリーを選んでください。");
  }
  return category;
}

function requireConsent(data) {
  if (data.consent !== true) {
    throw new HttpsError(
      "invalid-argument",
      "禁止事項を確認し、同意にチェックしてください。"
    );
  }
}

/** 写真を検証して Storage に保存し、公開URLとパスを返す。写真なしは null。 */
async function uploadPhoto(photoDataUrl, folder) {
  const parsed = parsePhotoDataUrl(photoDataUrl);
  if (parsed.error) throw new HttpsError("invalid-argument", parsed.error);
  if (!parsed.buffer) return { photoUrl: null, photoPath: null };

  const id = crypto.randomUUID();
  const path = `photos/${folder}/${id}.${photoExtension(parsed.contentType)}`;
  const file = bucket.file(path);
  await file.save(parsed.buffer, {
    contentType: parsed.contentType,
    metadata: { cacheControl: "public, max-age=86400" },
    resumable: false,
  });
  await file.makePublic();
  return {
    photoUrl: `https://storage.googleapis.com/${bucket.name}/${path}`,
    photoPath: path,
  };
}

async function deletePhoto(photoPath) {
  if (!photoPath) return;
  try {
    await bucket.file(photoPath).delete({ ignoreNotFound: true });
  } catch (err) {
    console.warn("photo delete failed", photoPath, err.message);
  }
}

/**
 * 非公開連絡先ドキュメントを作る。管理コードは平文を返して本人にだけ見せ、
 * DB にはハッシュだけを保存する。
 */
function newContact(fields) {
  const code = generateCode();
  const ref = db.collection("private_contacts").doc();
  return {
    code,
    ref,
    data: {
      ...fields,
      codeHash: hashCode(code),
      createdAt: ts(Date.now()),
    },
  };
}

async function findContactByCode(code) {
  const normalized = cleanText(code, 64);
  if (!normalized) return null;
  const snap = await db
    .collection("private_contacts")
    .where("codeHash", "==", hashCode(normalized))
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ref: doc.ref, ...doc.data() };
}

async function findContact(kind, refId) {
  const snap = await db
    .collection("private_contacts")
    .where("kind", "==", kind)
    .where("refId", "==", refId)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ref: doc.ref, ...doc.data() };
}

function publicItemFields(data) {
  return {
    title: requireText(data.title, 80, "タイトル"),
    category: requireCategory(data.category),
    description: cleanText(data.description, 1000),
  };
}

// ---------------------------------------------------------------- 物々交換

/** 物々交換・譲渡の投稿を作成する。 */
exports.createPost = onCall(async (request) => {
  await enforceRateLimit(request, "create", 20, 60 * 60 * 1000);
  const data = request.data || {};
  requireConsent(data);

  const kind = data.kind === "giveaway" ? "giveaway" : "exchange";
  const fields = publicItemFields(data);
  const snsUrl = requireSnsUrl(data.snsUrl);
  const photo = await uploadPhoto(data.photoDataUrl, "posts");

  const now = Date.now();
  const postRef = db.collection("posts").doc();
  const contact = newContact({
    kind: "post",
    refId: postRef.id,
    postId: postRef.id,
    snsUrl,
    deleteAfter: ts(now + POST_TTL_MS + CONTACT_KEEP_MS),
  });

  const batch = db.batch();
  batch.set(postRef, {
    kind,
    ...fields,
    photoUrl: photo.photoUrl,
    photoPath: photo.photoPath,
    status: "open",
    createdAt: ts(now),
    expiresAt: ts(now + POST_TTL_MS),
    matchedAt: null,
    matchedApplicationId: null,
  });
  batch.set(contact.ref, contact.data);
  await batch.commit();

  return { postId: postRef.id, code: contact.code };
});

/** 投稿へ交換（または譲渡の受け取り）を申し込む。 */
exports.applyToPost = onCall(async (request) => {
  await enforceRateLimit(request, "create", 20, 60 * 60 * 1000);
  const data = request.data || {};
  requireConsent(data);

  const postId = requireText(data.postId, 128, "投稿");
  const postSnap = await db.collection("posts").doc(postId).get();
  if (!postSnap.exists) {
    throw new HttpsError("not-found", "投稿が見つかりません。");
  }
  const post = postSnap.data();
  if (post.status !== "open" || Date.now() >= toMillis(post.expiresAt)) {
    throw new HttpsError(
      "failed-precondition",
      "この投稿はすでに終了しています。"
    );
  }

  const snsUrl = requireSnsUrl(data.snsUrl);
  let offerTitle = "";
  let offerDescription = "";
  let photo = { photoUrl: null, photoPath: null };
  if (post.kind === "exchange") {
    // 交換希望への申込みは、交換に出す品のタイトルが必須。
    offerTitle = requireText(data.offerTitle, 80, "交換に出す品のタイトル");
    offerDescription = cleanText(data.offerDescription, 1000);
    photo = await uploadPhoto(data.photoDataUrl, "applications");
  }
  // 譲渡への申込みは交換品なし。

  const now = Date.now();
  const appRef = db.collection("applications").doc();
  const contact = newContact({
    kind: "application",
    refId: appRef.id,
    postId,
    snsUrl,
    deleteAfter: ts(now + POST_TTL_MS + CONTACT_KEEP_MS),
  });

  const batch = db.batch();
  batch.set(appRef, {
    postId,
    offerTitle,
    offerDescription,
    photoUrl: photo.photoUrl,
    photoPath: photo.photoPath,
    message: cleanText(data.message, 1000),
    status: "pending",
    createdAt: ts(now),
  });
  batch.set(contact.ref, contact.data);
  await batch.commit();

  return { applicationId: appRef.id, code: contact.code };
});

/** 投稿者が管理コードで申込み一覧を見る。SNS リンクは含めない。 */
exports.listApplications = onCall(async (request) => {
  await enforceRateLimit(request, "code", 30, 60 * 60 * 1000);
  const data = request.data || {};
  const postId = requireText(data.postId, 128, "投稿");

  const contact = await findContactByCode(data.code);
  if (!contact || contact.kind !== "post" || contact.refId !== postId) {
    throw new HttpsError(
      "permission-denied",
      "管理コードが正しくありません。"
    );
  }

  const snap = await db
    .collection("applications")
    .where("postId", "==", postId)
    .orderBy("createdAt", "asc")
    .get();

  return {
    applications: snap.docs.map((doc) => {
      const app = doc.data();
      return {
        id: doc.id,
        offerTitle: app.offerTitle || "",
        offerDescription: app.offerDescription || "",
        photoUrl: app.photoUrl || null,
        message: app.message || "",
        status: app.status,
        createdAt: toMillis(app.createdAt),
      };
    }),
  };
});

/** 投稿者が申込みを1件承認して成立させる。 */
exports.approveApplication = onCall(async (request) => {
  await enforceRateLimit(request, "code", 30, 60 * 60 * 1000);
  const data = request.data || {};
  const postId = requireText(data.postId, 128, "投稿");
  const applicationId = requireText(data.applicationId, 128, "申込み");

  const contact = await findContactByCode(data.code);
  if (!contact || contact.kind !== "post" || contact.refId !== postId) {
    throw new HttpsError(
      "permission-denied",
      "管理コードが正しくありません。"
    );
  }

  const postRef = db.collection("posts").doc(postId);
  const appRef = db.collection("applications").doc(applicationId);
  const now = Date.now();

  await db.runTransaction(async (tx) => {
    const postSnap = await tx.get(postRef);
    const appSnap = await tx.get(appRef);
    if (!postSnap.exists || !appSnap.exists) {
      throw new HttpsError("not-found", "投稿または申込みが見つかりません。");
    }
    const post = postSnap.data();
    const app = appSnap.data();
    if (app.postId !== postId) {
      throw new HttpsError("invalid-argument", "申込みがこの投稿のものではありません。");
    }
    if (post.status !== "open" || now >= toMillis(post.expiresAt)) {
      throw new HttpsError("failed-precondition", "この投稿はすでに終了しています。");
    }
    if (app.status !== "pending") {
      throw new HttpsError("failed-precondition", "この申込みは処理済みです。");
    }
    tx.update(postRef, {
      status: "matched",
      matchedAt: ts(now),
      matchedApplicationId: applicationId,
    });
    tx.update(appRef, { status: "approved" });
  });

  // 他の申込みを見送りにし、連絡先の保持期限を整理する。
  const others = await db
    .collection("applications")
    .where("postId", "==", postId)
    .where("status", "==", "pending")
    .get();
  const batch = db.batch();
  others.docs.forEach((doc) => batch.update(doc.ref, { status: "rejected" }));

  const contactsSnap = await db
    .collection("private_contacts")
    .where("postId", "==", postId)
    .get();
  contactsSnap.docs.forEach((doc) => {
    const c = doc.data();
    const isParty =
      c.kind === "post" ||
      (c.kind === "application" && c.refId === applicationId);
    batch.update(doc.ref, {
      deleteAfter: ts(now + (isParty ? CONTACT_KEEP_MS : 24 * 60 * 60 * 1000)),
    });
  });
  await batch.commit();

  return { ok: true };
});

// ---------------------------------------------------------------- わらしべ

/** わらしべ長者のチェーンを開始する（①の投稿）。 */
exports.startChain = onCall(async (request) => {
  await enforceRateLimit(request, "create", 20, 60 * 60 * 1000);
  const data = request.data || {};
  requireConsent(data);

  const fields = publicItemFields(data);
  const snsUrl = requireSnsUrl(data.snsUrl);
  const photo = await uploadPhoto(data.photoDataUrl, "chains");

  const now = Date.now();
  const chainRef = db.collection("chains").doc();
  const itemRef = db.collection("chain_items").doc();
  const contact = newContact({
    kind: "chain_item",
    refId: itemRef.id,
    chainId: chainRef.id,
    position: 1,
    snsUrl,
    deleteAfter: ts(now + CHAIN_TTL_MS + CONTACT_KEEP_MS),
  });

  const batch = db.batch();
  batch.set(chainRef, {
    status: "active",
    count: 1,
    createdAt: ts(now),
    expiresAt: ts(now + CHAIN_TTL_MS),
    endedAt: null,
  });
  batch.set(itemRef, {
    chainId: chainRef.id,
    position: 1,
    ...fields,
    photoUrl: photo.photoUrl,
    photoPath: photo.photoPath,
    createdAt: ts(now),
  });
  batch.set(contact.ref, contact.data);
  await batch.commit();

  return { chainId: chainRef.id, code: contact.code };
});

/**
 * チェーンへ交換品を上書き投稿する。
 * ⑩が投稿された時点でゴールとして即終了する。
 */
exports.addChainItem = onCall(async (request) => {
  await enforceRateLimit(request, "create", 20, 60 * 60 * 1000);
  const data = request.data || {};
  requireConsent(data);

  const chainId = requireText(data.chainId, 128, "チェーン");
  const fields = publicItemFields(data);
  const snsUrl = requireSnsUrl(data.snsUrl);
  const photo = await uploadPhoto(data.photoDataUrl, "chains");

  const now = Date.now();
  const chainRef = db.collection("chains").doc(chainId);
  const itemRef = db.collection("chain_items").doc();
  const contact = newContact({
    kind: "chain_item",
    refId: itemRef.id,
    chainId,
    position: null, // トランザクション内で確定する
    snsUrl,
    deleteAfter: ts(now + CHAIN_TTL_MS + CONTACT_KEEP_MS),
  });

  let position = null;
  let goal = false;
  try {
    await db.runTransaction(async (tx) => {
      const chainSnap = await tx.get(chainRef);
      if (!chainSnap.exists) {
        throw new HttpsError("not-found", "チェーンが見つかりません。");
      }
      const chain = chainSnap.data();
      if (isChainEnded(chain, now)) {
        throw new HttpsError(
          "failed-precondition",
          "このわらしべ長者はすでに終了しています。"
        );
      }
      if (chain.count >= CHAIN_MAX) {
        throw new HttpsError(
          "failed-precondition",
          "このチェーンは10人でゴールしています。"
        );
      }
      position = chain.count + 1;
      goal = position >= CHAIN_MAX;

      tx.set(itemRef, {
        chainId,
        position,
        ...fields,
        photoUrl: photo.photoUrl,
        photoPath: photo.photoPath,
        createdAt: ts(now),
      });
      tx.set(contact.ref, { ...contact.data, position });
      tx.update(chainRef, {
        count: position,
        status: goal ? "goal" : "active",
        endedAt: goal ? ts(now) : null,
      });
    });
  } catch (err) {
    await deletePhoto(photo.photoPath);
    throw err;
  }

  if (goal) {
    // ゴール後は連絡先を終了から30日で掃除対象にする。
    const contactsSnap = await db
      .collection("private_contacts")
      .where("chainId", "==", chainId)
      .get();
    const batch = db.batch();
    contactsSnap.docs.forEach((doc) =>
      batch.update(doc.ref, { deleteAfter: ts(now + CONTACT_KEEP_MS) })
    );
    await batch.commit();
  }

  return { chainId, position, goal, code: contact.code };
});

/**
 * 終了したチェーンの最終品を、新しい1週間チェーンとして再出品する。
 * ①または最終参加者の管理コードで認可し、SNS リンクは改めて必須。
 */
exports.relistChain = onCall(async (request) => {
  await enforceRateLimit(request, "code", 30, 60 * 60 * 1000);
  const data = request.data || {};
  requireConsent(data);

  const chainId = requireText(data.chainId, 128, "チェーン");
  const snsUrl = requireSnsUrl(data.snsUrl);

  const chainSnap = await db.collection("chains").doc(chainId).get();
  if (!chainSnap.exists) {
    throw new HttpsError("not-found", "チェーンが見つかりません。");
  }
  const chain = chainSnap.data();
  const now = Date.now();
  if (!isChainEnded(chain, now)) {
    throw new HttpsError(
      "failed-precondition",
      "進行中のチェーンは再出品できません。"
    );
  }

  const contact = await findContactByCode(data.code);
  if (
    !contact ||
    contact.kind !== "chain_item" ||
    contact.chainId !== chainId ||
    (contact.position !== 1 && contact.position !== chain.count)
  ) {
    throw new HttpsError(
      "permission-denied",
      "再出品できるのは、最初の投稿者か最終参加者の管理コードだけです。"
    );
  }

  const itemsSnap = await db
    .collection("chain_items")
    .where("chainId", "==", chainId)
    .orderBy("position", "desc")
    .limit(1)
    .get();
  if (itemsSnap.empty) {
    throw new HttpsError("not-found", "最終品が見つかりません。");
  }
  const finalItem = itemsSnap.docs[0].data();

  // 写真は旧チェーンの掃除で消えないよう複製する。
  let photoUrl = finalItem.photoUrl || null;
  let photoPath = null;
  if (finalItem.photoPath) {
    photoPath = `photos/chains/${crypto.randomUUID()}.${photoExtension(
      finalItem.photoPath.endsWith(".png")
        ? "image/png"
        : finalItem.photoPath.endsWith(".webp")
          ? "image/webp"
          : "image/jpeg"
    )}`;
    try {
      await bucket.file(finalItem.photoPath).copy(bucket.file(photoPath));
      await bucket.file(photoPath).makePublic();
      photoUrl = `https://storage.googleapis.com/${bucket.name}/${photoPath}`;
    } catch (err) {
      console.warn("photo copy failed", err.message);
      photoUrl = null;
      photoPath = null;
    }
  }

  const newChainRef = db.collection("chains").doc();
  const itemRef = db.collection("chain_items").doc();
  const newContactDoc = newContact({
    kind: "chain_item",
    refId: itemRef.id,
    chainId: newChainRef.id,
    position: 1,
    snsUrl,
    deleteAfter: ts(now + CHAIN_TTL_MS + CONTACT_KEEP_MS),
  });

  const batch = db.batch();
  batch.set(newChainRef, {
    status: "active",
    count: 1,
    createdAt: ts(now),
    expiresAt: ts(now + CHAIN_TTL_MS),
    endedAt: null,
    relistedFrom: chainId,
  });
  batch.set(itemRef, {
    chainId: newChainRef.id,
    position: 1,
    title: finalItem.title,
    category: finalItem.category,
    description: finalItem.description || "",
    photoUrl,
    photoPath,
    createdAt: ts(now),
  });
  batch.set(newContactDoc.ref, newContactDoc.data);
  await batch.commit();

  return { chainId: newChainRef.id, code: newContactDoc.code };
});

// ---------------------------------------------------------------- 開示・通報

/**
 * 管理コードで、成立した相手の SNS リンクだけを開示する。
 * 成立していない相手・第三者には何も返さない。
 */
exports.revealContacts = onCall(async (request) => {
  await enforceRateLimit(request, "code", 30, 60 * 60 * 1000);
  const data = request.data || {};

  const me = await findContactByCode(data.code);
  if (!me) {
    throw new HttpsError(
      "permission-denied",
      "管理コードが正しくありません。"
    );
  }

  const counterparts = [];
  const now = Date.now();

  if (me.kind === "post") {
    const postSnap = await db.collection("posts").doc(me.refId).get();
    const post = postSnap.exists ? postSnap.data() : null;
    if (post && post.status === "matched" && post.matchedApplicationId) {
      const other = await findContact("application", post.matchedApplicationId);
      if (other) {
        counterparts.push({ label: "交換相手（申込者）", snsUrl: other.snsUrl });
      }
    }
  } else if (me.kind === "application") {
    const appSnap = await db.collection("applications").doc(me.refId).get();
    const app = appSnap.exists ? appSnap.data() : null;
    if (app && app.status === "approved") {
      const other = await findContact("post", app.postId);
      if (other) {
        counterparts.push({ label: "投稿者", snsUrl: other.snsUrl });
      }
    }
  } else if (me.kind === "chain_item") {
    const chainSnap = await db.collection("chains").doc(me.chainId).get();
    const chain = chainSnap.exists ? chainSnap.data() : null;
    if (chain) {
      const ended = isChainEnded(chain, now);
      const positions = chainCounterpartPositions(
        me.position,
        chain.count,
        ended
      );
      if (positions.length > 0) {
        const snap = await db
          .collection("private_contacts")
          .where("chainId", "==", me.chainId)
          .where("position", "in", positions)
          .get();
        snap.docs
          .map((doc) => doc.data())
          .sort((a, b) => a.position - b.position)
          .forEach((other) => {
            const isFinalPair =
              ended &&
              ((me.position === 1 && other.position === chain.count) ||
                (me.position === chain.count && other.position === 1));
            counterparts.push({
              label: isFinalPair
                ? `${CIRCLED[other.position - 1]}の人（最終ポイント⇄最初の投稿者）`
                : `${CIRCLED[other.position - 1]}の人`,
              snsUrl: other.snsUrl,
            });
          });
      }
    }
  }

  return { kind: me.kind, counterparts };
});

/** 通報を受け付ける。運営が Firebase コンソールで確認・削除する。 */
exports.reportContent = onCall(async (request) => {
  await enforceRateLimit(request, "report", 10, 60 * 60 * 1000);
  const data = request.data || {};
  const targetType = cleanText(data.targetType, 32);
  const targetId = requireText(data.targetId, 128, "対象");
  const reason = requireText(data.reason, 500, "通報理由");
  if (!["post", "chain"].includes(targetType)) {
    throw new HttpsError("invalid-argument", "通報対象が正しくありません。");
  }
  await db.collection("reports").add({
    targetType,
    targetId,
    reason,
    status: "open",
    createdAt: ts(Date.now()),
  });
  return { ok: true };
});

// ---------------------------------------------------------------- 掃除

async function deletePostCascade(postDoc) {
  const post = postDoc.data();
  await deletePhoto(post.photoPath);
  const apps = await db
    .collection("applications")
    .where("postId", "==", postDoc.id)
    .get();
  for (const appDoc of apps.docs) {
    await deletePhoto(appDoc.data().photoPath);
    await appDoc.ref.delete();
  }
  const contacts = await db
    .collection("private_contacts")
    .where("postId", "==", postDoc.id)
    .get();
  for (const contactDoc of contacts.docs) {
    await contactDoc.ref.delete();
  }
  await postDoc.ref.delete();
}

async function deleteChainCascade(chainDoc) {
  const items = await db
    .collection("chain_items")
    .where("chainId", "==", chainDoc.id)
    .get();
  for (const itemDoc of items.docs) {
    await deletePhoto(itemDoc.data().photoPath);
    await itemDoc.ref.delete();
  }
  const contacts = await db
    .collection("private_contacts")
    .where("chainId", "==", chainDoc.id)
    .get();
  for (const contactDoc of contacts.docs) {
    await contactDoc.ref.delete();
  }
  await chainDoc.ref.delete();
}

/**
 * 期限切れ掃除（毎日 03:00 JST）。
 * - 物々交換: 3ヶ月経過した未成立投稿を削除。成立済みは成立から30日後に削除。
 * - わらしべ: 開始から90日経過し終了しているチェーンを削除。
 * - 非公開連絡先: deleteAfter を過ぎたものを削除（SNS リンクを残し続けない）。
 * - 試行回数制限の古い記録を削除。
 */
exports.cleanupExpired = onSchedule(
  { schedule: "0 3 * * *", timeZone: "Asia/Tokyo" },
  async () => {
    const now = Date.now();
    let deleted = 0;

    const expiredPosts = await db
      .collection("posts")
      .where("expiresAt", "<", ts(now))
      .limit(200)
      .get();
    for (const postDoc of expiredPosts.docs) {
      const post = postDoc.data();
      if (post.status === "matched") {
        const matchedAt = toMillis(post.matchedAt) || 0;
        if (now - matchedAt < CONTACT_KEEP_MS) continue;
      }
      await deletePostCascade(postDoc);
      deleted++;
    }

    const oldChains = await db
      .collection("chains")
      .where("createdAt", "<", ts(now - POST_TTL_MS))
      .limit(200)
      .get();
    for (const chainDoc of oldChains.docs) {
      if (!isChainEnded(chainDoc.data(), now)) continue;
      await deleteChainCascade(chainDoc);
      deleted++;
    }

    const staleContacts = await db
      .collection("private_contacts")
      .where("deleteAfter", "<", ts(now))
      .limit(500)
      .get();
    for (const contactDoc of staleContacts.docs) {
      await contactDoc.ref.delete();
      deleted++;
    }

    const staleLimits = await db
      .collection("rate_limits")
      .where("windowStart", "<", now - 24 * 60 * 60 * 1000)
      .limit(500)
      .get();
    for (const limitDoc of staleLimits.docs) {
      await limitDoc.ref.delete();
    }

    console.log(`cleanupExpired: deleted ${deleted} documents`);
  }
);
