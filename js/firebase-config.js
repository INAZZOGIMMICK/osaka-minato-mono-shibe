// ============================================================
// Firebase 設定（差し替え箇所）
//
// Firebase コンソール → プロジェクトの設定 → マイアプリ（ウェブ）で
// 発行される firebaseConfig を、ここに貼り替えてください。
// 手順の詳細は README.md を参照。
//
// 注意: この設定値は公開されても問題ない種類のものです
// （アクセス制御は firestore.rules / storage.rules と
//   Cloud Functions 側で行います）。
// ============================================================

export const firebaseConfig = {
  apiKey: "AIzaSyCCNgZlWurt4DedxZSOGTJoVP9dpMTFXAg",
  authDomain: "minatoku-mono-shibe.firebaseapp.com",
  projectId: "minatoku-mono-shibe",
  storageBucket: "minatoku-mono-shibe.firebasestorage.app",
  messagingSenderId: "646738224952",
  appId: "1:646738224952:web:716b51a0b387b9ae1b03cd",
};

// Cloud Functions のリージョン（functions/index.js の setGlobalOptions と合わせる）
export const FUNCTIONS_REGION = "asia-northeast1";

export const isConfigured = !firebaseConfig.apiKey.startsWith("YOUR_");
