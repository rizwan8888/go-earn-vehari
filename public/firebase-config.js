// Firebase WEB config for project go-ea-6249d.
//
// This is the public client config (same values the Muse app uses). It is
// safe to ship in browser code by design: it only identifies the project.
// Real protection is (1) Firestore Security Rules (already published) and
// (2) Firebase Auth authorized domains — at deploy time add the real domain
// in Firebase Console -> Authentication -> Settings -> Authorized domains.
//
// To point the app at a different Firebase project, change the values below
// (Firebase Console -> Project settings -> Your apps -> Web app).
// NEVER put a service account, gateway key, or wallet key in this file.
window.FIREBASE_CONFIG = {
  apiKey: "AIzaSyDZ7uXnywPchtSjJxmdBcjT58xgG0zqY0E",
  authDomain: "go-ea-6249d.firebaseapp.com",
  projectId: "go-ea-6249d",
  storageBucket: "go-ea-6249d.firebasestorage.app",
  messagingSenderId: "91323233252",
  appId: "1:91323233252:web:ab2cb83246bc4af779cdf1"
};
