# Superseded authentication approach

The unfinished direct Google OAuth and custom email/password implementation was replaced by the owner-selected Firebase Spark integration on November 21, 2026. There are no mounted custom-password signup/login or direct Google OAuth endpoints.

The current contract is [firebase-auth-contract.md](firebase-auth-contract.md). Google and any-email/password signup use the official Firebase browser SDK; email ownership must be verified before Respawn membership. Respawn never receives or stores passwords. The existing managed database continues to store Firebase UID/project mappings and hash-only, revocable application sessions. Existing Manus members and their saved content are preserved; no email-based account merging is performed.

Only the public Firebase Web app configuration is supplied through secure runtime configuration. No Google OAuth client secret, Gmail password, service-account key, billing account or Blaze plan is required. Firebase Spark authentication does not make the app's hosting, media processing, storage or AI services free.
