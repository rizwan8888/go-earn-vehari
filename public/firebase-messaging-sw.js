// Go Earn Vehari — Firebase Cloud Messaging service worker (Phase 3).
// Background push notifications ke liye. App band/background mein ho to
// notification yahan se dikhti hai; foreground mein app.js toast dikhata hai.
//
// Neeche wali config public web config hai (public/firebase-config.js wali
// hi values) — isay firebase-config.js ke saath sync rakho. Ye secret nahi
// hai; asal protection Firestore Rules + Auth authorized domains hain.
// Service account / gateway keys / wallet private key kabhi yahan nahi —
// woh sirf server ki .env mein hoti hain.
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyDZ7uXnywPchtSjJxmdBcjT58xgG0zqY0E",
  authDomain: "go-ea-6249d.firebaseapp.com",
  projectId: "go-ea-6249d",
  storageBucket: "go-ea-6249d.firebasestorage.app",
  messagingSenderId: "91323233252",
  appId: "1:91323233252:web:ab2cb83246bc4af779cdf1"
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const n = (payload && (payload.notification || payload.data)) || {};
  const title = n.title || "Go Earn Vehari";
  const options = {
    body: n.body || n.message || "",
    icon: "/favicon.ico",
  };
  self.registration.showNotification(title, options);
});
