// もの×しべ フロントエンド
// GitHub Pages に置ける静的構成。Firebase JS SDK は CDN から動的 import する。
// 公開データの読み取りは Firestore 直接、書き込みと SNS 開示は
// すべて Cloud Functions 経由（ブラウザから直接書けない）。

import { firebaseConfig, FUNCTIONS_REGION, isConfigured } from "./firebase-config.js";

const CATEGORIES = [
  "家具・家電",
  "衣類",
  "本・メディア",
  "子ども用品",
  "趣味・スポーツ",
  "生活雑貨",
  "その他",
];
const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
const CHAIN_MAX = 10;

const state = {
  posts: [],
  chains: [],
  itemsByChain: new Map(),
  kindFilter: "all",
  callable: null, // Cloud Functions 呼び出し関数
};

// ------------------------------------------------------------ utilities

const $ = (sel) => document.querySelector(sel);

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toMillis(value) {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.seconds === "number") return value.seconds * 1000;
  return null;
}

function remainingText(expiresAtMs) {
  const diff = expiresAtMs - Date.now();
  if (diff <= 0) return "終了";
  const days = Math.floor(diff / 86400000);
  if (days >= 1) return `あと${days}日`;
  const hours = Math.max(1, Math.floor(diff / 3600000));
  return `あと約${hours}時間`;
}

function isChainEnded(chain) {
  if (chain.status === "goal" || chain.status === "ended") return true;
  const expires = toMillis(chain.expiresAt);
  return expires != null && Date.now() >= expires;
}

async function callFunction(name, data) {
  if (!state.callable) {
    throw new Error(
      "Firebase の設定がまだ入っていません。js/firebase-config.js を差し替えてください。"
    );
  }
  try {
    const result = await state.callable(name)(data);
    return result.data;
  } catch (err) {
    // Cloud Functions の HttpsError メッセージをそのまま見せる
    throw new Error(err?.message || "通信に失敗しました。時間をおいてお試しください。");
  }
}

/**
 * 写真を長辺1200px目安に圧縮し、canvas 再描画で EXIF（位置情報など）を除去する。
 * 戻り値は JPEG の data URL。写真なしは null。
 */
async function compressPhoto(file) {
  if (!file) return null;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" })
    .catch(() => createImageBitmap(file));
  const maxSide = 1200;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL("image/jpeg", 0.82);
}

// ------------------------------------------------------------ splash

function initSplash() {
  const splash = $("#splash");
  const app = $("#app");
  let dismissed = false;
  let touchStartY = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    splash.classList.add("leaving");
    app.removeAttribute("aria-hidden");
    setTimeout(() => splash.remove(), 1100);
  };

  splash.addEventListener("click", dismiss);
  splash.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") dismiss();
  });
  splash.addEventListener(
    "touchstart",
    (e) => {
      touchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );
  splash.addEventListener(
    "touchmove",
    (e) => {
      if (touchStartY == null) return;
      if (touchStartY - e.touches[0].clientY > 48) dismiss();
    },
    { passive: true }
  );
}

// ------------------------------------------------------------ modal

function openModal(html) {
  $("#modal-content").innerHTML = html;
  $("#modal-overlay").hidden = false;
  document.body.style.overflow = "hidden";
}

function closeModal() {
  $("#modal-overlay").hidden = true;
  $("#modal-content").innerHTML = "";
  document.body.style.overflow = "";
}

function initModal() {
  $("#modal-close").addEventListener("click", closeModal);
  $("#modal-overlay").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });
}

function showCodeModal(code, message) {
  openModal(`
    <h2>管理コード</h2>
    <p><strong>${escapeHtml(message)}</strong></p>
    <div class="code-display"><div class="code-value">${escapeHtml(code)}</div></div>
    <p>このコードは<strong>今回だけ表示</strong>されます。スクリーンショット等で必ず控えてください。
    紛失すると復旧できません。管理コードを他人に教えないでください。</p>
    <button type="button" class="btn btn-black form-submit" id="copy-code">コードをコピー</button>
    <p id="copy-done" hidden>コピーしました。</p>
  `);
  $("#copy-code").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code);
      $("#copy-done").hidden = false;
    } catch {
      $("#copy-done").hidden = false;
      $("#copy-done").textContent = "コピーできませんでした。手で控えてください。";
    }
  });
}

// ------------------------------------------------------------ form parts

function categoryOptions(selected = "") {
  return CATEGORIES.map(
    (c) =>
      `<option value="${escapeHtml(c)}" ${c === selected ? "selected" : ""}>${escapeHtml(c)}</option>`
  ).join("");
}

function itemFieldsHtml({ titleLabel = "タイトル" } = {}) {
  return `
    <div class="form-field">
      <label for="f-title">${escapeHtml(titleLabel)} *</label>
      <input type="text" id="f-title" maxlength="80" required>
    </div>
    <div class="form-field">
      <label for="f-category">カテゴリー *</label>
      <select id="f-category" required>${categoryOptions()}</select>
    </div>
    <div class="form-field">
      <label for="f-description">説明</label>
      <textarea id="f-description" maxlength="1000" placeholder="状態・サイズ・受け渡し希望エリアなど"></textarea>
    </div>
    <div class="form-field">
      <label for="f-photo">写真</label>
      <input type="file" id="f-photo" accept="image/*">
      <div class="hint">自動で圧縮され、位置情報（EXIF）は除去されます。</div>
      <img id="f-photo-preview" class="photo-preview" alt="" hidden>
    </div>
  `;
}

function snsFieldHtml() {
  return `
    <div class="form-field">
      <label for="f-sns">連絡用SNSリンク *</label>
      <input type="url" id="f-sns" placeholder="https://www.instagram.com/..." required>
      <div class="hint">必須ですが公開されません。成立した相手同士だけに表示されます。</div>
    </div>
  `;
}

function consentHtml() {
  return `
    <div class="form-field">
      <label class="consent-row">
        <input type="checkbox" id="f-consent" required>
        <span>規約・禁止事項（食品・刃物・現金・金券などは交換禁止）を確認し、同意します。</span>
      </label>
    </div>
  `;
}

function bindPhotoPreview() {
  const input = $("#f-photo");
  if (!input) return;
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    const preview = $("#f-photo-preview");
    if (!file || !preview) return;
    try {
      preview.src = await compressPhoto(file);
      preview.hidden = false;
    } catch {
      preview.hidden = true;
    }
  });
}

async function readPhotoDataUrl() {
  const input = $("#f-photo");
  const file = input?.files?.[0];
  if (!file) return null;
  return compressPhoto(file);
}

function formErrorHtml() {
  return `<div class="form-error" id="form-error" hidden></div>`;
}

function showFormError(message) {
  const el = $("#form-error");
  if (el) {
    el.textContent = message;
    el.hidden = false;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

async function handleSubmit(form, handler) {
  const button = form.querySelector("[type=submit]");
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "送信中…";
  try {
    await handler();
  } catch (err) {
    showFormError(err.message || "送信に失敗しました。");
    button.disabled = false;
    button.textContent = original;
  }
}

// ------------------------------------------------------------ 物々交換

function renderPosts() {
  const list = $("#post-list");
  const query = $("#filter-search").value.trim().toLowerCase();
  const category = $("#filter-category").value;
  const now = Date.now();

  const visible = state.posts.filter((post) => {
    if (toMillis(post.expiresAt) <= now && post.status !== "matched") return false;
    if (state.kindFilter !== "all" && post.kind !== state.kindFilter) return false;
    if (category && post.category !== category) return false;
    if (query) {
      const haystack = `${post.title} ${post.description || ""} ${post.category}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  $("#post-loading").hidden = true;
  $("#post-empty").hidden = visible.length > 0;

  list.innerHTML = visible
    .map((post) => {
      const matched = post.status === "matched";
      const giveaway = post.kind === "giveaway";
      return `
      <article class="card">
        <div class="card-photo">
          ${post.photoUrl
            ? `<img src="${escapeHtml(post.photoUrl)}" alt="${escapeHtml(post.title)}" loading="lazy">`
            : `<span class="no-photo">○△□×</span>`}
        </div>
        <div class="card-body">
          <div class="card-meta">
            ${giveaway ? `<span class="badge badge-giveaway">無料・譲渡</span>` : `<span class="badge">交換希望</span>`}
            <span class="badge">${escapeHtml(post.category)}</span>
            ${matched ? `<span class="badge badge-matched">交換成立</span>` : ""}
            <span class="card-days">掲載 ${remainingText(toMillis(post.expiresAt))}</span>
          </div>
          <h3 class="card-title">${escapeHtml(post.title)}</h3>
          ${post.description ? `<p class="card-desc">${escapeHtml(post.description)}</p>` : ""}
          <div class="card-actions">
            ${matched
              ? `<span class="badge badge-matched">成立済み</span>`
              : `<button type="button" class="btn btn-red btn-small" data-apply="${escapeHtml(post.id)}">
                   ${giveaway ? "もらいたい（無料・譲渡）" : "交換を申し込む"}
                 </button>`}
            <button type="button" class="btn btn-white btn-small" data-applications="${escapeHtml(post.id)}">申込みを見る（投稿者）</button>
            <button type="button" class="report-link" data-report-post="${escapeHtml(post.id)}">通報</button>
          </div>
        </div>
      </article>`;
    })
    .join("");

  list.querySelectorAll("[data-apply]").forEach((btn) =>
    btn.addEventListener("click", () => openApplyForm(btn.dataset.apply))
  );
  list.querySelectorAll("[data-applications]").forEach((btn) =>
    btn.addEventListener("click", () => openApplications(btn.dataset.applications))
  );
  list.querySelectorAll("[data-report-post]").forEach((btn) =>
    btn.addEventListener("click", () => openReportForm("post", btn.dataset.reportPost))
  );
}

function openPostForm() {
  let kind = "exchange";
  openModal(`
    <h2>投稿する</h2>
    ${formErrorHtml()}
    <form id="post-form">
      <div class="form-field">
        <label>投稿タイプ *</label>
        <div class="kind-select">
          <button type="button" class="kind-option is-selected" data-kind="exchange">交換希望</button>
          <button type="button" class="kind-option giveaway" data-kind="giveaway">無料で譲ります<br><small>（譲渡・取りに来れる人へ）</small></button>
        </div>
        <div class="hint" id="kind-hint">交換品を出してくれる人を募集します。</div>
      </div>
      ${itemFieldsHtml()}
      ${snsFieldHtml()}
      ${consentHtml()}
      <button type="submit" class="btn btn-red form-submit">投稿する</button>
    </form>
  `);
  bindPhotoPreview();

  document.querySelectorAll(".kind-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      kind = btn.dataset.kind;
      document.querySelectorAll(".kind-option").forEach((b) =>
        b.classList.toggle("is-selected", b === btn)
      );
      $("#kind-hint").textContent =
        kind === "giveaway"
          ? "交換品を用意してもらう必要はありません。取りに来れる人に無料で譲ります。"
          : "交換品を出してくれる人を募集します。";
    });
  });

  $("#post-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      const result = await callFunction("createPost", {
        kind,
        title: $("#f-title").value,
        category: $("#f-category").value,
        description: $("#f-description").value,
        snsUrl: $("#f-sns").value,
        photoDataUrl: await readPhotoDataUrl(),
        consent: $("#f-consent").checked,
      });
      showCodeModal(result.code, "投稿を受け付けました。申込みの確認と承認に使う管理コードです。");
      await loadData();
    });
  });
}

function openApplyForm(postId) {
  const post = state.posts.find((p) => p.id === postId);
  if (!post) return;
  const giveaway = post.kind === "giveaway";

  openModal(`
    <h2>${giveaway ? "もらいたい（無料・譲渡）" : "交換を申し込む"}</h2>
    <p><strong>${escapeHtml(post.title)}</strong> への申込み</p>
    ${formErrorHtml()}
    <form id="apply-form">
      ${giveaway
        ? `<p>交換品を用意する必要はありません。SNSリンクとメッセージだけで申し込めます。</p>`
        : `
      <div class="form-field">
        <label for="f-offer-title">交換に出す品のタイトル *</label>
        <input type="text" id="f-offer-title" maxlength="80" required>
      </div>
      <div class="form-field">
        <label for="f-offer-description">交換に出す品の詳細</label>
        <textarea id="f-offer-description" maxlength="1000" placeholder="状態・サイズなど"></textarea>
      </div>
      <div class="form-field">
        <label for="f-photo">交換に出す品の写真</label>
        <input type="file" id="f-photo" accept="image/*">
        <div class="hint">自動で圧縮され、位置情報（EXIF）は除去されます。</div>
        <img id="f-photo-preview" class="photo-preview" alt="" hidden>
      </div>`}
      <div class="form-field">
        <label for="f-message">メッセージ</label>
        <textarea id="f-message" maxlength="1000" placeholder="受け渡しの希望など"></textarea>
      </div>
      ${snsFieldHtml()}
      ${consentHtml()}
      <button type="submit" class="btn btn-red form-submit">申し込む</button>
    </form>
  `);
  bindPhotoPreview();

  $("#apply-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      const result = await callFunction("applyToPost", {
        postId,
        offerTitle: giveaway ? "" : $("#f-offer-title").value,
        offerDescription: giveaway ? "" : $("#f-offer-description").value,
        photoDataUrl: giveaway ? null : await readPhotoDataUrl(),
        message: $("#f-message").value,
        snsUrl: $("#f-sns").value,
        consent: $("#f-consent").checked,
      });
      showCodeModal(
        result.code,
        "申込みを受け付けました。成立したら、この管理コードで投稿者のSNSリンクを確認できます。"
      );
    });
  });
}

function openApplications(postId) {
  openModal(`
    <h2>申込み一覧（投稿者用）</h2>
    <p>投稿時の管理コードを入力してください。申込者のSNSリンクは、成立させるまで表示されません。</p>
    ${formErrorHtml()}
    <form id="applications-form">
      <div class="form-field">
        <label for="f-code">管理コード *</label>
        <input type="text" id="f-code" autocomplete="off" required style="text-transform:uppercase">
      </div>
      <button type="submit" class="btn btn-black form-submit">申込みを見る</button>
    </form>
    <div id="applications-list" style="margin-top:16px"></div>
  `);

  $("#applications-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("#f-code").value;
    handleSubmit(e.target, async () => {
      const { applications } = await callFunction("listApplications", { postId, code });
      const container = $("#applications-list");
      if (applications.length === 0) {
        container.innerHTML = `<p class="empty">まだ申込みがありません。</p>`;
        return;
      }
      container.innerHTML = applications
        .map(
          (app) => `
        <div class="application-item">
          ${app.photoUrl ? `<img src="${escapeHtml(app.photoUrl)}" alt="${escapeHtml(app.offerTitle)}">` : ""}
          <h4>${escapeHtml(app.offerTitle || "（譲渡の申込み）")}</h4>
          ${app.offerDescription ? `<p>${escapeHtml(app.offerDescription)}</p>` : ""}
          ${app.message ? `<p>メッセージ: ${escapeHtml(app.message)}</p>` : ""}
          <p>状態: ${app.status === "approved" ? "成立" : app.status === "rejected" ? "見送り" : "申込中"}</p>
          ${app.status === "pending"
            ? `<button type="button" class="btn btn-red btn-small" data-approve="${escapeHtml(app.id)}">この人と成立させる</button>`
            : ""}
        </div>`
        )
        .join("");

      container.querySelectorAll("[data-approve]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await callFunction("approveApplication", {
              postId,
              applicationId: btn.dataset.approve,
              code,
            });
            openModal(`
              <h2>交換成立！</h2>
              <p>成立しました。下の「管理コードで連絡先を確認」にあなたの管理コードを入れると、
              相手のSNSリンクが表示されます。相手にも同じようにあなたのリンクが表示されます。</p>
              <button type="button" class="btn btn-black form-submit" onclick="document.querySelector('#modal-close').click()">閉じる</button>
            `);
            await loadData();
          } catch (err) {
            showFormError(err.message);
            btn.disabled = false;
          }
        });
      });
    });
  });
}

// ------------------------------------------------------------ わらしべ

function renderChains() {
  const list = $("#chain-list");
  $("#chain-loading").hidden = true;
  $("#chain-empty").hidden = state.chains.length > 0;

  list.innerHTML = state.chains
    .map((chain) => {
      const items = (state.itemsByChain.get(chain.id) || [])
        .slice()
        .sort((a, b) => a.position - b.position);
      const current = items[items.length - 1];
      const ended = isChainEnded(chain);
      const goal = chain.status === "goal";
      const count = chain.count || items.length;
      const history = items
        .map(
          (item, i) =>
            `${i > 0 ? "<span>→</span>" : ""}<span class="hist-item ${item === current ? "hist-current" : ""}">${CIRCLED[item.position - 1] || item.position} ${escapeHtml(item.title)}</span>`
        )
        .join("");

      return `
      <article class="card">
        <div class="card-photo">
          ${current?.photoUrl
            ? `<img src="${escapeHtml(current.photoUrl)}" alt="${escapeHtml(current.title)}" loading="lazy">`
            : `<span class="no-photo">○△□×</span>`}
        </div>
        <div class="card-body">
          <div class="card-meta">
            ${goal
              ? `<span class="badge badge-goal">ゴール！</span>`
              : ended
                ? `<span class="badge badge-matched">わらしべ長者終了</span>`
                : `<span class="badge">進行中</span>`}
            ${current ? `<span class="badge">${escapeHtml(current.category)}</span>` : ""}
            ${ended ? "" : `<span class="card-days">期限まで ${remainingText(toMillis(chain.expiresAt))}</span>`}
          </div>
          <h3 class="card-title">${current ? escapeHtml(current.title) : "（品なし）"}</h3>
          ${current?.description ? `<p class="card-desc">${escapeHtml(current.description)}</p>` : ""}
          <div class="progress-wrap">
            <div class="progress-bar"><div class="progress-fill" style="width:${Math.min(100, (count / CHAIN_MAX) * 100)}%"></div></div>
            <div class="progress-text">現在 ${CIRCLED[count - 1] || count}／${CHAIN_MAX}人${
              ended ? "" : `・ゴールまであと${CHAIN_MAX - count}人`
            }</div>
          </div>
          <div class="chain-history">${history}</div>
          ${ended && current
            ? `<div class="final-note">最終ポイント: ${escapeHtml(current.title)}<br>
               最初の投稿者が受け取る品です。</div>`
            : ""}
          <div class="card-actions">
            ${ended
              ? `<button type="button" class="btn btn-black btn-small" data-relist="${escapeHtml(chain.id)}">再出品する</button>`
              : `<button type="button" class="btn btn-red btn-small" data-add-item="${escapeHtml(chain.id)}">この品と交換する（上書き投稿）</button>`}
            <button type="button" class="report-link" data-report-chain="${escapeHtml(chain.id)}">通報</button>
          </div>
        </div>
      </article>`;
    })
    .join("");

  list.querySelectorAll("[data-add-item]").forEach((btn) =>
    btn.addEventListener("click", () => openChainItemForm(btn.dataset.addItem))
  );
  list.querySelectorAll("[data-relist]").forEach((btn) =>
    btn.addEventListener("click", () => openRelistForm(btn.dataset.relist))
  );
  list.querySelectorAll("[data-report-chain]").forEach((btn) =>
    btn.addEventListener("click", () => openReportForm("chain", btn.dataset.reportChain))
  );
}

function openStartChainForm() {
  openModal(`
    <h2>わらしべ長者をはじめる</h2>
    <p>最初の品（①）を出します。期限は1週間、最大10人で⑩がゴールです。
    最終ポイントの品は、あなた（最初の投稿者）が受け取ります。</p>
    ${formErrorHtml()}
    <form id="chain-form">
      ${itemFieldsHtml({ titleLabel: "最初の品のタイトル" })}
      ${snsFieldHtml()}
      ${consentHtml()}
      <button type="submit" class="btn btn-red form-submit">はじめる</button>
    </form>
  `);
  bindPhotoPreview();
  $("#chain-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      const result = await callFunction("startChain", {
        title: $("#f-title").value,
        category: $("#f-category").value,
        description: $("#f-description").value,
        snsUrl: $("#f-sns").value,
        photoDataUrl: await readPhotoDataUrl(),
        consent: $("#f-consent").checked,
      });
      showCodeModal(result.code, "チェーンを開始しました。連絡先確認に使う管理コードです。");
      await loadData();
    });
  });
}

function openChainItemForm(chainId) {
  const chain = state.chains.find((c) => c.id === chainId);
  const items = state.itemsByChain.get(chainId) || [];
  const current = items[items.length - 1];
  openModal(`
    <h2>交換品を上書き投稿</h2>
    <p>現在の品「<strong>${escapeHtml(current?.title || "")}</strong>」と交換する品を出します。
    あなたの品が新しい現在の品になり、前の品は履歴に残ります。</p>
    ${formErrorHtml()}
    <form id="chain-item-form">
      ${itemFieldsHtml({ titleLabel: "交換に出す品のタイトル" })}
      ${snsFieldHtml()}
      ${consentHtml()}
      <button type="submit" class="btn btn-red form-submit">上書き投稿する</button>
    </form>
  `);
  bindPhotoPreview();
  $("#chain-item-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      const result = await callFunction("addChainItem", {
        chainId,
        title: $("#f-title").value,
        category: $("#f-category").value,
        description: $("#f-description").value,
        snsUrl: $("#f-sns").value,
        photoDataUrl: await readPhotoDataUrl(),
        consent: $("#f-consent").checked,
      });
      showCodeModal(
        result.code,
        result.goal
          ? "⑩でゴールしました！管理コードで、隣の人と最初の投稿者のSNSリンクを確認できます。"
          : `${CIRCLED[result.position - 1]}として参加しました。管理コードで隣の人のSNSリンクを確認できます。`
      );
      await loadData();
    });
  });
}

function openRelistForm(chainId) {
  openModal(`
    <h2>再出品する</h2>
    <p>最終ポイントの品で、新しい1週間のチェーンをはじめます。
    再出品できるのは、最初の投稿者か最終参加者の管理コードを持つ人だけです。</p>
    ${formErrorHtml()}
    <form id="relist-form">
      <div class="form-field">
        <label for="f-code">管理コード *</label>
        <input type="text" id="f-code" autocomplete="off" required style="text-transform:uppercase">
      </div>
      ${snsFieldHtml()}
      ${consentHtml()}
      <button type="submit" class="btn btn-black form-submit">再出品する</button>
    </form>
  `);
  $("#relist-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      const result = await callFunction("relistChain", {
        chainId,
        code: $("#f-code").value,
        snsUrl: $("#f-sns").value,
        consent: $("#f-consent").checked,
      });
      showCodeModal(result.code, "再出品しました。新しいチェーンの管理コードです。");
      await loadData();
    });
  });
}

// ------------------------------------------------------------ 開示・通報・規約

function initReveal() {
  $("#reveal-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const resultEl = $("#reveal-result");
    resultEl.textContent = "確認中…";
    try {
      const { counterparts } = await callFunction("revealContacts", {
        code: $("#reveal-code").value,
      });
      if (!counterparts || counterparts.length === 0) {
        resultEl.textContent =
          "まだ成立した相手がいません。成立すると、ここに相手のSNSリンクが表示されます。";
        return;
      }
      resultEl.innerHTML =
        `<p>成立した相手のSNSリンク:</p><ul>` +
        counterparts
          .map(
            (c) =>
              `<li>${escapeHtml(c.label)}: <a href="${escapeHtml(c.snsUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.snsUrl)}</a></li>`
          )
          .join("") +
        `</ul>`;
    } catch (err) {
      resultEl.textContent = err.message;
    }
  });
}

function openReportForm(targetType, targetId) {
  openModal(`
    <h2>通報する</h2>
    ${formErrorHtml()}
    <form id="report-form">
      <div class="form-field">
        <label for="f-reason">通報理由 *</label>
        <textarea id="f-reason" maxlength="500" required placeholder="禁止物・詐欺の疑いなど"></textarea>
      </div>
      <button type="submit" class="btn btn-black form-submit">通報する</button>
    </form>
  `);
  $("#report-form").addEventListener("submit", (e) => {
    e.preventDefault();
    handleSubmit(e.target, async () => {
      await callFunction("reportContent", {
        targetType,
        targetId,
        reason: $("#f-reason").value,
      });
      openModal(`<h2>通報を受け付けました</h2><p>運営が確認します。ありがとうございます。</p>`);
    });
  });
}

function openRules() {
  openModal(`
    <h2>規約・禁止事項</h2>
    <div class="rules-body">
      <p>「もの×しべ」は大阪市港区内の物々交換・わらしべ長者・無料譲渡のための掲示板です。
      会員登録はありません。以下の規約に同意した方だけが投稿・申込みできます。</p>

      <h3>交換・譲渡できないもの（禁止物）</h3>
      <ul>
        <li>食品・食材・飲料（手作り食品を含む）</li>
        <li>刃物、武器、危険物、火薬・燃料類</li>
        <li>現金、金券、商品券、プリペイドカード、電子マネー、暗号資産など金品全般</li>
        <li>医薬品、医療機器、コンタクトレンズ</li>
        <li>酒類、たばこ、電子たばこ</li>
        <li>生き物（動物・昆虫・魚など）</li>
        <li>盗品、偽ブランド品、権利者の許可のない複製品</li>
        <li>個人情報を含むもの（名簿、他人の写真・書類など）</li>
        <li>法律で所持・譲渡が禁止・制限されているもの全般</li>
        <li>腐敗・汚損・衛生上の問題があるもの、リコール対象品</li>
        <li>現金化・転売を目的とした出品、チケット類</li>
      </ul>

      <h3>禁止行為</h3>
      <ul>
        <li>詐欺、なりすまし、虚偽の投稿</li>
        <li>金銭の要求、追加料金の請求、外部サイトへの誘導による金銭取引</li>
        <li>港区外での受け渡しの強要、深夜・自宅への訪問の強要</li>
        <li>他人への迷惑行為、誹謗中傷、個人情報の公開</li>
        <li>同じ内容の大量投稿、荒らし行為</li>
      </ul>

      <h3>物々交換・譲渡のルール</h3>
      <ul>
        <li>投稿の掲載期間は3ヶ月です。期限を過ぎると自動で終了・削除されます。</li>
        <li>「無料で譲ります」は、取りに来れる人への無償譲渡です。金銭のやり取りは禁止です。</li>
        <li>受け渡しは当事者同士で、公共の場所・日中の時間帯を推奨します。</li>
      </ul>

      <h3>わらしべ長者のルール</h3>
      <ul>
        <li>期限は開始から1週間、参加者は最大10人です。⑩が投稿された時点でゴールとして終了します。</li>
        <li>隣同士が交換し、最終ポイントの品は最初の投稿者が受け取ります。</li>
        <li>10人に届く前に1週間が過ぎた場合は、その時点の最後の品が最終ポイントです。</li>
      </ul>

      <h3>SNSリンクと管理コード</h3>
      <ul>
        <li>連絡用SNSリンクの入力は必須ですが、掲示板上には公開されません。</li>
        <li>SNSリンクは、交換が成立した相手同士だけに、管理コードを入力した画面で表示されます。</li>
        <li>管理コードは投稿・申込みのたびに1回だけ表示されます。紛失しても復旧できません。</li>
        <li>管理コードを他人に教えないでください。教えた場合、その人があなたとして連絡先を見られます。</li>
        <li>成立した相手がSNSリンクを第三者に広めることは、仕組みでは防げません。自己責任でご利用ください。</li>
      </ul>

      <h3>その他</h3>
      <ul>
        <li>当事者間のトラブルについて、運営は責任を負いません。</li>
        <li>規約違反の投稿は、通報または運営の判断で削除することがあります。</li>
        <li>期限切れの投稿・写真・連絡先情報は、定期的に削除されます。</li>
      </ul>
    </div>
  `);
}

// ------------------------------------------------------------ data / init

async function loadData() {
  if (!state.db) {
    renderPosts();
    renderChains();
    return;
  }
  const { collection, query, orderBy, limit, getDocs } = state.firestore;
  try {
    const [postsSnap, chainsSnap, itemsSnap] = await Promise.all([
      getDocs(query(collection(state.db, "posts"), orderBy("createdAt", "desc"), limit(200))),
      getDocs(query(collection(state.db, "chains"), orderBy("createdAt", "desc"), limit(100))),
      getDocs(query(collection(state.db, "chain_items"), orderBy("createdAt", "desc"), limit(1000))),
    ]);
    state.posts = postsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.chains = chainsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.itemsByChain = new Map();
    itemsSnap.docs.forEach((d) => {
      const item = { id: d.id, ...d.data() };
      if (!state.itemsByChain.has(item.chainId)) state.itemsByChain.set(item.chainId, []);
      state.itemsByChain.get(item.chainId).push(item);
    });
  } catch (err) {
    console.error("loadData failed", err);
  }
  renderPosts();
  renderChains();
}

async function initFirebase() {
  if (!isConfigured) {
    $("#config-warning").hidden = false;
    $("#post-loading").hidden = true;
    $("#chain-loading").hidden = true;
    renderPosts();
    renderChains();
    return;
  }
  const [{ initializeApp }, firestore, { getFunctions, httpsCallable }] =
    await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js"),
      import("https://www.gstatic.com/firebasejs/11.6.0/firebase-functions.js"),
    ]);
  const app = initializeApp(firebaseConfig);
  state.db = firestore.getFirestore(app);
  state.firestore = firestore;
  const functions = getFunctions(app, FUNCTIONS_REGION);
  state.callable = (name) => httpsCallable(functions, name);
  await loadData();
}

function initModeSwitch() {
  const barterBtn = $("#mode-barter");
  const warashibeBtn = $("#mode-warashibe");
  const show = (mode) => {
    barterBtn.classList.toggle("is-active", mode === "barter");
    warashibeBtn.classList.toggle("is-active", mode === "warashibe");
    $("#section-barter").hidden = mode !== "barter";
    $("#section-warashibe").hidden = mode !== "warashibe";
  };
  barterBtn.addEventListener("click", () => show("barter"));
  warashibeBtn.addEventListener("click", () => show("warashibe"));
}

function initFilters() {
  const categorySelect = $("#filter-category");
  categorySelect.innerHTML =
    `<option value="">すべてのカテゴリー</option>` + categoryOptions();
  $("#filter-search").addEventListener("input", renderPosts);
  categorySelect.addEventListener("change", renderPosts);
  document.querySelectorAll(".kind-filter .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.kindFilter = chip.dataset.kind;
      document.querySelectorAll(".kind-filter .chip").forEach((c) =>
        c.classList.toggle("is-active", c === chip)
      );
      renderPosts();
    });
  });
}

initSplash();
initModal();
initModeSwitch();
initFilters();
initReveal();
$("#open-post-form").addEventListener("click", openPostForm);
$("#open-chain-form").addEventListener("click", openStartChainForm);
$("#open-rules").addEventListener("click", openRules);
initFirebase();
