# Respawn Lounge implementation

Build a new working application, not a prototype. The supplied GitHub repository contains only README.md. Deliver a responsive installable web app for Android/iPhone/tablets/Windows/macOS browsers; app-store-native binaries are not implied by this web build.

## Architecture

Use the initialized React/TypeScript/Vite frontend and Express backend, Manus OAuth application sessions, managed MySQL for persisted records and media jobs, durable object storage for uploaded video and rendered clips, and a bounded FFmpeg processing worker included in the production Docker image. Private media is served only through permission-checked application endpoints; do not return storage keys or directly accessible object URLs to clients. No fake people, streams, squads, transcripts, or success states. Empty states must lead to real creation actions.

The player captures its actual source-relative currentTime, never wall-clock live edge. Uploads/replays produce playable cuts; live provider replay/DVR availability determines whether cuts are ready or genuinely bookmarked for later processing. Cloudflare Stream is the supported broadcast provider; connection and permissions must be checked and credentials securely configured. No paid broadcast begins automatically. External streams remain provider-supported playback/bookmarks where a clipping API is unavailable.

Clipping uses 15/30/60-second member defaults, clamps the previous interval at zero, preserves playback and the source audience, supports Edit and Undo, and persists a private tray. Editor renders real original/9:16/1:1 cropped outputs with repositioning, editable timed captions and optional overlays. Publication is a confirmed action and requires source permission. Watch Original uses the original source start and access checks.

Sidekick has opt-in saved name/avatar/tone/accent/preferences, text and supported push-to-talk, server-side AI and transcription, deterministic offline clip handling, permission-checked actions, transcript search, editable vertical drafts, timestamped recaps, real squad matching and actual studio settings. Unavailable services are identified honestly. Drafts may be prepared immediately; publication/messages/broadcasts/spending require confirmation. No spending tool is implemented.

Community includes public/private Lounges, membership requests and owner approval, published clips and source videos, squads with game/platform/mic/availability/capacity/expiry and confirmed join requests. Studio includes actual upload, creator permission settings, source audience, title/scheduling, connected stream destination and browser mic check. Live connection setup is gated on valid provider configuration, not simulated.

## Project structure

- `client/src/components/lounge/`: shared shell, player, editor, Sidekick and creation/settings dialogs.
- `client/src/pages/`: home/discover, Clip Tray, Lounges, squads, Studio, profile/settings and shared clip routes.
- `shared/app-types.ts`: domain types and API contracts.
- `server/features/`: authorization, persistence, media processing, community/studio and Sidekick routes.
- `drizzle/`: additive managed database schema/migrations.
- `client/public/`: route manifest, install manifest, logo/icons and service worker. No private media caching.
- `server/*.test.ts`: focused permission, interval, processing and tool confirmation tests.

## Design

The user corrected the visual direction: gamer-themed neon colors, not warm paper or pastel surfaces. Keep the working layout and all functionality; replace the visual palette throughout the app.

**Design movement:** Neon arcade lounge with near-black gaming surfaces, electric accent lighting and high-contrast utility chrome.

**Core principles:** Content-first asymmetry; clearly reachable actions; honest operational state; community over vanity metrics.

**Color philosophy:** Midnight black #090B14 and dark indigo panels #121625 make gameplay the focus. Neon cyan #00E5FF leads navigation and action states; electric violet #A855F7 and hot pink #FF3DA6 distinguish Sidekick and community accents; acid lime #B6FF3B highlights capture. Bright neutral text remains readable without glowing body copy. Error/warning colors remain semantic.

**Layout paradigm:** A narrow left navigation rail and spacious editorial content column on desktop, turning into a bottom thumb navigation and single-column flow on phones. Player/tray use adjacent workspace panels where space permits.

**Signature elements:** A neon geometric respawn loop mark, small mono status labels, cyan/violet edge lighting and luminous clipping buttons. Apply the palette to forms, dialogs, editor, Sidekick, settings, mobile navigation, install icons and offline page—not just the discovery banner.

**Interaction:** Immediate reversible capture; explicit public-action confirmation; real progress and error recovery.

**Animation:** 160–220ms opacity/translation transitions, subtle saved confirmation, no autoplaying decorative animation; respect reduced motion.

**Typography:** Space Grotesk for the wordmark/headlines, Inter for controls and reading, monospace for timecodes/status. Large concise headlines and spacious readable form labels.

**Brand essence:** The place gamers keep their moments and find their people. Grounded, playful, capable.

**Brand voice:** Direct and friendly. Examples: “Good moments deserve a replay.” and “Saved. Keep playing.”

**Wordmark:** Lowercase respawn with a custom angular loop mark and compact LOUNGE sublabel.

**Signature color:** Electric cyan #00E5FF, with electric violet and acid-lime supporting accents.

## Material constraints

A new community starts empty. Real broadcast and the delayed-live verification require a configured streaming provider and an actual broadcaster. No credentials, paid accounts, or stream footage have been supplied by the user. Confirm the implementation plan and securely connect available services as needed. Separate building/checkpointing from public publication. Do not claim unexecuted second-account or live-broadcast checks as passed.

## Approved change — live provider deferred

The user explicitly chose “Build the rest and leave live-provider connection disabled for now.” Do not require provider credentials, create paid live resources, or claim live-broadcast tests passed. Keep disconnected availability explicit and supported integration ready for later connection. Complete actual uploaded-video clipping, editor, private community, squads, Sidekick and responsive/installable web experience now.

## Approved addition — regular posts

Add real text and photo posts in the existing gamer-neon style. A visible Create Post action on desktop and mobile opens a composer with text, up to four JPG/PNG/WebP photos (8 MiB each), local previews/removal and a clear profile/public or joined-Lounge destination. Text-only and photo-only posts are supported; empty posts are rejected. The explicit Post button publishes only to the displayed audience. Keep video upload separately discoverable.

Persist post records in the existing managed appRecords table and sanitized photos in durable object storage. Decode and re-encode uploaded photos with Sharp, bound bytes/pixels/dimensions, remove metadata and reject unsupported/invalid files. Never expose storage keys or signed object URLs. Private-Lounge posts/photos require current membership on every read; audience derives from the selected Lounge and cannot be broadened by client fields. Only the author can edit text/remove attachments or delete a post. Deletion revokes app access but does not promise physical object deletion.

Show regular posts in a Discover community feed, My Profile and each joined Lounge, with durable refresh, real author/time/audience labels, photo enlargement and shareable post links. Add /post/:id and keep route declarations in sync. Keep empty/error/uploading states truthful, revoke local preview blobs and partition query data by authenticated identity. Reuse the existing neon variables and responsive layout without new decorative assets or fabricated posts.

## Approved social-platform direction — personal worlds, not just clips

Respawn Lounge is social media for gamers, content creators and streamers. This expansion makes the public member profile a first-class destination, separate from the private Clip Tray. Add /u/:id public/member/private profile pages, /profile for my profile, /profile/edit for a full appearance/identity/privacy editor, and /people for a real member directory. A saved profile can identify as gamer, creator and/or streamer, with display name, headline, biography, pronouns, emoji status, selected games/platforms, and validated social/channel links. Uploaded avatars and banners plus emoji avatars are supported. No invented people or follower counts.

Build a Myspace-inspired live-preview editor, with safe structured controls rather than executable user HTML/CSS. Offer solid/custom/neon colors; gradient/image/video profile backgrounds; uploaded faded ghost image overlays; positioning, size/tile, opacity, blur and dark-overlay controls; custom accent/secondary/text/card colors; card opacity, glow, font, corner and classic/spotlight/compact layout options; section visibility and reordering; presets and a deliberate reset. Uploaded static JPG/PNG/WebP artwork is decoded and re-encoded without metadata. Background MP4/WebM clips are validated and re-encoded to silent, bounded H264 MP4 with poster, up to 20 MiB / 30 seconds. Media storage is durable and application-owned; unreferenced draft uploads are owner-only; every read enforces the current profile visibility, with no raw object keys/addresses exposed. Replaced artwork is no longer publicly accessible through old profile-media URLs.

Profile settings include public/members/private visibility, discoverability, following, comment/reaction permissions on the owner's regular posts, follower-count visibility, reduced motion and optional background autoplay. Profile visibility affects the profile page/artwork; existing posts retain the explicit audiences chosen when posting, clearly explained in settings. Respect OS reduced motion, never play background audio, give an accessible motion toggle, keep editor/app chrome readable, and isolate profile themes from navigation and other members' pages. Visibility must be checked server-side, not just hidden in UI.

Add real follow/unfollow, emoji reactions and comments on regular posts, with durable records and existing post/Lounge ACL checks on every read/mutation. No auto-follow, posting, messaging or broad public publication during development. Add a reusable categorized emoji picker to profile status, bios and regular post text/comments. Link post authors to actual profile pages and reuse custom avatars in the navigation/feed. Current stream-provider connection remains intentionally disabled; no paid services are created. Advanced options are functional, not nonworking notification/DM/stream toggles. No arbitrary scripts, CSS or external background URLs are accepted.

## Supplied personal-profile reference — music, art and individual mini-sites

User’s November 20 reference shows a distinct personal mini-site: full-width illustrated name/banner, large portrait in a left identity column, custom chrome panel headers and frames, about/quote/favorite-music boxes, an actual music player, featured friends and comments in independent right-hand modules. Reuse this composition and visual hierarchy, not the photographed browser frame, person, trademark or unlicensed music. User-supplied art remains the source of personal imagery; no fake friends/artwork/tracks. Existing modern neon defaults remain selectable; add a Chrome / Myspace-style starting preset, square portrait, cozy-width choice, visually coherent framed headings and independent personal-world modules.

Extend Profile with a backward-compatible world object (defaults filled on legacy read/save), worldMedia DTO for explicitly selected owner-owned uploads, and separate world module order/visibility: favorite quote+author; favorite music tags and up to three titled/credited music tracks; up to twelve titled/captioned art images; up to six named plain-text custom panels with individual accent colors; up to eight featured people using actual visible saved profile IDs (privacy checked). All functionality uses the existing editor/save workflow and live preview. Custom panels may express interests, setup specs, commissions, streaming schedule text or anything else without scripts or arbitrary executable HTML/CSS. Existing bio/posts/clips and profile audiences remain independent and unchanged.

Upload owned/licensed music explicitly (MP3/WAV/M4A/OGG, 15 MiB / 10 minutes per track, rights acknowledgement), validate actual audio-only containers and duration, re-encode bounded metadata-free MP3 with FFmpeg, use durable object storage and protected no-store application delivery including byte ranges. No catalog of copyrighted songs is bundled or fetched. Visitors explicitly press Play; never force audible autoplay. The real music player supports play/pause, seek, duration/current time, volume, next/previous playlist selection, permission-safe stale-ticket renewal and error/loading states, and stops on unmount/profile change. Decorative equalizer moves only while audio actually plays and respects reduced motion. Preview playback may be manually requested, but no social writes/publishing are available from preview. Artwork uses existing native static image sanitation. Draft music/art is owner-only until Save, and old URLs revoke for nonowners after references/visibility change.

Files: shared/profile-world-types.ts owns models; server/features/profile-world.ts owns validation/serialization/featured-people and profile-world-media.ts owns durable media; profiles.ts integrates legacy defaults and extended save. Client ProfileWorld.tsx, WorldEditor.tsx, ProfileMusicPlayer.tsx and profile-world.css keep new modules isolated; existing Profile/ProfileEditor integrate them. Theme changes stay scoped to each member world, responsive classic columns collapse on phone; no paid provider setup or publication is requested.

## Approved independent member sign-up — Google or any email

New members must not need a Manus account. Add a dedicated neon, mobile-friendly account page with Create account and Sign in, Google sign-in using real Google OIDC and any-email/password registration and login. Email means Gmail, Outlook, Yahoo or any valid mailbox; a Gmail address in the email form is not Google OAuth. Keep existing Manus sign-in as a secondary option for existing members; preserve all saved numeric member IDs, profiles, posts and permissions. Never auto-link or take over an existing member based solely on an email match.

Use existing managed MySQL users and appRecords for atomic account creation, private salted password hashes, OAuth identity records, persistent rate limits and hash-only independently revocable opaque sessions. No schema deletion or fake test accounts in the shared database. Secure email forms with a browser-bound CSRF token, bounded asynchronous password hashing, generic invalid-login errors and current session lookup; HttpOnly Secure SameSite=None cookies for public HTTPS Preview. Google uses a fixed configured HTTPS public origin, authorization code, PKCE, one-use browser-bound state and nonce, server-side exchange and signed ID-token verification for exact audience/issuer/expiry/nonce/verified email, with Google subject as identity. No inbox/Gmail scopes, provider access tokens, passwords or credentials in DTOs/logs/storage outside the private auth records.

Google requires owner-supplied OAuth web client credentials and exact registered callback; show unavailable honestly until configured. Email/password accounts can work without an email-delivery provider but are explicitly unverified, never auto-merged with Google/Manus identities. Do not invent verification or password-recovery emails without configured delivery. This change does not authorize publication or changing the platform access gate. Files: server/features/member-auth\*.ts for independent auth, shared/member-auth-types.ts for contracts, client auth page/components and existing entry points; SDK/context bridge recognizes native sessions before existing Manus sessions and logout revokes both.

## Selected provider — Firebase Spark (November 21)

The user explicitly selected Firebase Spark to keep authentication on its no-cost plan. This supersedes the unfinished direct-Google/custom-password registration approach above: Google and email/password credentials are now managed by Firebase Authentication. Do not enable Blaze, billing, phone/SMS, Firestore, Firebase Storage, hosting migration or paid services. Respawn’s existing managed social data and Manus members remain untouched. Existing Manus sign-in is kept for those accounts; Firebase identities map transactionally by (Firebase project ID, verified UID), never by an email match.

Use the official modular Firebase browser SDK for Google popup login, email/password signup/login, actual verification-email delivery, resend/check verification and password-reset emails within Spark quotas. Email signup creates a Firebase account but must verify ownership before obtaining a Respawn member session. Verification/recovery errors must reflect actual provider responses, not fake success. No server receives passwords. Only a whitelisted public web firebaseConfig object is needed from the owner; no Gmail password, direct Google OAuth client secret, service-account key or billing account is required for this integration.

Server validates Firebase RS256 ID tokens against fixed Google Secure Token public keys with exact project audience/issuer, expiry/issued-at/authentication time, supported provider, UID and verified email, then checks the official fixed accounts:lookup endpoint for current UID/email, emailVerified, disabled and validSince. Mint hash-only opaque app sessions capped at the proof’s expiry (at most one hour); the browser SDK refreshes provider proof and renews sessions safely. Firebase dashboard disable/revocation can invalidate outstanding app sessions at latest their capped expiry; do not claim instantaneous cross-provider revocation without administrative credentials. Native app logout revokes the app session and signs out Firebase; provider restoration must not sign users back in after an explicit logout or overwrite a legacy Manus account. No token/password/secret logging, no arbitrary account merging or user-origin redirects. All availability is truthful until a valid owner Firebase configuration and enabled Google/Email providers exist.

Configuration: RESPAWN_FIREBASE_WEB_CONFIG is the public Web app firebaseConfig JSON object; server exposes only apiKey, authDomain, projectId and appId to initialize the browser SDK. The owner creates/selects a Spark project, registers Web app Respawn Lounge, enables Google and Email/Password and authorizes the deployed website domain. No real users/emails are created during testing; saves and GitHub backup remain separate from publication.

Successful verified Firebase login clears the stale legacy browser cookie without touching that member's saved records. A legacy method switch clears native sessions only after its own browser-bound OAuth state and provider identity checks succeed, not through a normal logout-CSRF bypass. Native session rotations share a private hash-only family; native logout atomically tombstones that family so concurrent renewal/late cookie responses cannot revive it. Browser Web Locks and credential-free BroadcastChannel/storage logout epochs coordinate same-origin tabs where supported and suppress automatic restoration after sign-out. Provider popups remain user-activated, and server revocation is authoritative when browser coordination is unavailable. Retain tombstones and old cookie-family references until a future cleanup can safely preserve their revocation semantics.
