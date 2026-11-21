import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { appRecords, users, type User } from "../../drizzle/schema";
import { database } from "./store";
import {
  digest,
  SESSION_MS,
  busy,
  invalidSession,
  isToken,
} from "./member-auth-security";
import {
  firebaseConfiguration,
  type VerifiedFirebaseIdentity,
} from "./member-auth-firebase";

type AuthDatabase = ReturnType<typeof database>;
type Connection = Pick<AuthDatabase, "select" | "insert" | "update">;
export const AUTH_KINDS = {
  firebaseIdentity: "member-firebase-identity",
  session: "member-session",
  sessionFamily: "member-session-family",
  throttle: "member-throttle",
} as const;
export const sessionId = (token: string) => `member-session:${digest(token)}`;
/** Length-framed components avoid ambiguities; neither UID nor project-dependent email is an identity key. */
export const firebaseSubjectHash = (projectId: string, uid: string) =>
  digest(JSON.stringify([projectId, uid]));
export const firebaseIdentityId = (subjectHash: string) =>
  `member-firebase:${subjectHash}`;

interface FirebaseIdentity {
  id: string;
  provider: "firebase";
  projectId: string;
  subjectHash: string;
  userId: number | null;
}
interface PrivateSessionFamily {
  id: string;
  userId: number;
  provider: "firebase";
  projectId: string;
  subjectHash: string;
  createdAt: number;
  // Durable tombstone: never delete/recreate this family on rotation or expiry.
  revokedAt: number | null;
}
export interface PrivateSession {
  id: string;
  familyId: string;
  userId: number;
  provider: "firebase";
  projectId: string;
  subjectHash: string;
  authTime: number;
  idTokenExpiresAt: number;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}
interface Throttle {
  id: string;
  windowStart: number;
  attempts: number;
}

async function read<T>(
  conn: Connection,
  kind: string,
  id: string,
  lock = false
): Promise<T | undefined> {
  const query = conn
    .select()
    .from(appRecords)
    .where(and(eq(appRecords.kind, kind), eq(appRecords.id, id)))
    .limit(1);
  const [row] = await (lock ? query.for("update") : query);
  return row?.payload as T | undefined;
}
async function update(
  conn: Connection,
  kind: string,
  id: string,
  payload: object,
  ownerId?: number
) {
  await conn
    .update(appRecords)
    .set({
      payload,
      ...(ownerId === undefined ? {} : { ownerId }),
      revision: sql`${appRecords.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(and(eq(appRecords.kind, kind), eq(appRecords.id, id)));
}
function databaseCode(error: unknown): string | undefined {
  let current = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth++
  ) {
    const e = current as { code?: string; cause?: unknown };
    if (typeof e.code === "string") return e.code;
    current = e.cause;
  }
}
async function transaction<T>(
  fn: Parameters<AuthDatabase["transaction"]>[0]
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await database().transaction(fn)) as T;
    } catch (error) {
      if (
        attempt >= 2 ||
        !["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(
          databaseCode(error) ?? ""
        )
      )
        throw error;
      await new Promise(resolve => setTimeout(resolve, 15 + attempt * 15));
    }
  }
}

/** Charge only fully verified identities: rejected/unverified registration never writes app records. */
export async function chargeAttempts(ip: string, subjectHash?: string) {
  const now = Date.now();
  const buckets = [
    { id: `member-rate:firebase:ip:${digest(ip)}`, limit: 50 },
    ...(subjectHash
      ? [
          {
            id: `member-rate:firebase:subject:${digest(subjectHash)}`,
            limit: 12,
          },
        ]
      : []),
  ].sort((a, b) => a.id.localeCompare(b.id));
  const denied = await transaction<boolean>(async tx => {
    let denied = false;
    for (const bucket of buckets) {
      const initial: Throttle = {
        id: bucket.id,
        windowStart: now,
        attempts: 0,
      };
      await tx
        .insert(appRecords)
        .values({
          id: bucket.id,
          kind: AUTH_KINDS.throttle,
          ownerId: 0,
          payload: initial,
        })
        .onDuplicateKeyUpdate({ set: { id: sql`${appRecords.id}` } });
      const stored = await read<Throttle>(
        tx,
        AUTH_KINDS.throttle,
        bucket.id,
        true
      );
      if (
        !stored ||
        stored.id !== bucket.id ||
        !Number.isSafeInteger(stored.attempts) ||
        stored.attempts < 0 ||
        !Number.isFinite(stored.windowStart)
      )
        throw new Error("Invalid authentication throttle record");
      const current =
        now >= stored.windowStart + 15 * 60 * 1000 ? initial : stored;
      if (current.attempts >= bucket.limit) denied = true;
      await update(tx, AUTH_KINDS.throttle, bucket.id, {
        ...current,
        attempts: Math.min(current.attempts + 1, bucket.limit + 1),
      });
    }
    return denied;
  });
  if (denied) throw busy();
}
function nativeUser(user: User | undefined): user is User {
  return Boolean(
    user &&
      /^respawn:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        user.openId
      ) &&
      user.loginMethod === "respawn-firebase"
  );
}
function validMapping(
  value: FirebaseIdentity | undefined,
  id: string,
  projectId: string,
  subjectHash: string
): value is FirebaseIdentity {
  return Boolean(
    value &&
      value.id === id &&
      value.provider === "firebase" &&
      value.projectId === projectId &&
      value.subjectHash === subjectHash &&
      (value.userId === null ||
        (Number.isSafeInteger(value.userId) && value.userId > 0))
  );
}

export async function firebaseAccount(
  identity: VerifiedFirebaseIdentity,
  token: string,
  oldToken?: string
): Promise<number> {
  if (
    !isToken(token) ||
    (oldToken !== undefined && (!isToken(oldToken) || oldToken === token))
  )
    throw invalidSession();
  return transaction<number>(async tx => {
    const config = firebaseConfiguration();
    const now = Date.now();
    const expiresAt = Math.min(
      identity.idTokenExpiresAt * 1000,
      now + SESSION_MS
    );
    if (!config || config.projectId !== identity.projectId || expiresAt <= now)
      throw invalidSession();
    const subjectHash = firebaseSubjectHash(identity.projectId, identity.uid);
    // Family -> session -> mapping is the shared lock order for renewal/logout.
    // Discovery reads may be stale under REPEATABLE READ; both locked reads below
    // are current reads, so logout wins even if discovery preceded its commit.
    const previous =
      oldToken === undefined
        ? undefined
        : await lockSessionFamily(tx, oldToken, config.projectId);
    if (
      previous &&
      (previous.session.revokedAt !== null ||
        previous.family.revokedAt !== null)
    )
      throw invalidSession();
    const id = firebaseIdentityId(subjectHash);
    const initial: FirebaseIdentity = {
      id,
      provider: "firebase",
      projectId: identity.projectId,
      subjectHash,
      userId: null,
    };
    // No-op upsert takes the unique-key lock; mapping and randomized member ID commit together.
    await tx
      .insert(appRecords)
      .values({
        id,
        kind: AUTH_KINDS.firebaseIdentity,
        ownerId: 0,
        payload: initial,
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${appRecords.id}` } });
    const mapping = await read<FirebaseIdentity>(
      tx,
      AUTH_KINDS.firebaseIdentity,
      id,
      true
    );
    if (!validMapping(mapping, id, identity.projectId, subjectHash))
      throw invalidSession();
    let userId = mapping.userId;
    if (userId === null) {
      // Never query by email or reuse a Manus member/openId; this code never promotes a role.
      const [created] = await tx
        .insert(users)
        .values({
          openId: `respawn:${randomUUID()}`,
          name: identity.name,
          email: identity.email,
          loginMethod: "respawn-firebase",
          role: "user",
          lastSignedIn: new Date(),
        })
        .$returningId();
      if (!created || !Number.isSafeInteger(created.id) || created.id <= 0)
        throw new Error("Account creation failed");
      userId = created.id;
      await update(
        tx,
        AUTH_KINDS.firebaseIdentity,
        id,
        { ...mapping, userId },
        userId
      );
    } else {
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!nativeUser(user)) throw invalidSession();
      await tx
        .update(users)
        .set({ lastSignedIn: new Date() })
        .where(eq(users.id, userId));
    }
    const sameSubject = previous?.session.subjectHash === subjectHash;
    if (sameSubject && previous!.session.userId !== userId)
      throw invalidSession();
    const family: PrivateSessionFamily = sameSubject
      ? previous!.family
      : {
          id: `member-session-family:${digest(randomUUID())}`,
          userId,
          provider: "firebase",
          projectId: identity.projectId,
          subjectHash,
          createdAt: now,
          revokedAt: null,
        };
    if (!sameSubject) {
      // A fully verified UID switch is intentional, never an email merge. Its
      // old family tombstone and the distinct new family commit atomically.
      if (previous) await revokeFamilyIn(tx, previous.family);
      await tx.insert(appRecords).values({
        id: family.id,
        kind: AUTH_KINDS.sessionFamily,
        ownerId: userId,
        payload: family,
      });
    }
    const session: PrivateSession = {
      id: sessionId(token),
      familyId: family.id,
      userId,
      provider: "firebase",
      projectId: identity.projectId,
      subjectHash,
      authTime: identity.authTime,
      idTokenExpiresAt: identity.idTokenExpiresAt,
      createdAt: now,
      expiresAt,
      revokedAt: null,
    };
    await tx.insert(appRecords).values({
      id: session.id,
      kind: AUTH_KINDS.session,
      ownerId: userId,
      payload: session,
    });
    // Retire only this cookie: the next cookie deliberately shares its family.
    if (previous) await retireSessionIn(tx, previous.session);
    // A queued transaction cannot extend a proof that expires during account creation.
    if (
      expiresAt <= Date.now() ||
      firebaseConfiguration()?.projectId !== identity.projectId
    )
      throw invalidSession();
    return expiresAt;
  });
}
function validSession(
  session: PrivateSession | undefined,
  id: string,
  projectId: string,
  allowExpiredOrRetired = false
): session is PrivateSession {
  const now = Date.now();
  return Boolean(
    session &&
      session.id === id &&
      typeof session.familyId === "string" &&
      /^member-session-family:[a-f0-9]{64}$/.test(session.familyId) &&
      session.provider === "firebase" &&
      session.projectId === projectId &&
      typeof session.subjectHash === "string" &&
      /^[a-f0-9]{64}$/.test(session.subjectHash) &&
      (session.revokedAt === null ||
        (allowExpiredOrRetired &&
          Number.isSafeInteger(session.revokedAt) &&
          session.revokedAt! >= session.createdAt &&
          session.revokedAt! <= now)) &&
      Number.isSafeInteger(session.userId) &&
      session.userId > 0 &&
      Number.isSafeInteger(session.createdAt) &&
      session.createdAt > 0 &&
      session.createdAt <= now &&
      Number.isSafeInteger(session.authTime) &&
      session.authTime > 0 &&
      session.authTime * 1000 <= session.createdAt &&
      Number.isSafeInteger(session.idTokenExpiresAt) &&
      session.idTokenExpiresAt > 0 &&
      Number.isSafeInteger(session.expiresAt) &&
      (allowExpiredOrRetired || session.expiresAt > now) &&
      session.expiresAt > session.createdAt &&
      session.expiresAt <= session.createdAt + SESSION_MS &&
      session.expiresAt <= session.idTokenExpiresAt * 1000
  );
}
function validFamily(
  family: PrivateSessionFamily | undefined,
  session: PrivateSession,
  allowRevoked = false
): family is PrivateSessionFamily {
  const now = Date.now();
  return Boolean(
    family &&
      family.id === session.familyId &&
      family.provider === "firebase" &&
      family.projectId === session.projectId &&
      family.subjectHash === session.subjectHash &&
      family.userId === session.userId &&
      Number.isSafeInteger(family.createdAt) &&
      family.createdAt > 0 &&
      family.createdAt <= session.createdAt &&
      (family.revokedAt === null ||
        (allowRevoked &&
          Number.isSafeInteger(family.revokedAt) &&
          family.revokedAt! >= family.createdAt &&
          family.revokedAt! <= now))
  );
}
function sameSession(left: PrivateSession, right: PrivateSession): boolean {
  return (
    left.id === right.id &&
    left.familyId === right.familyId &&
    left.provider === right.provider &&
    left.projectId === right.projectId &&
    left.userId === right.userId &&
    left.subjectHash === right.subjectHash &&
    left.createdAt === right.createdAt &&
    left.authTime === right.authTime &&
    left.idTokenExpiresAt === right.idTokenExpiresAt &&
    left.expiresAt === right.expiresAt
  );
}
async function lockSessionFamily(
  conn: Connection,
  token: string,
  projectId: string
): Promise<{ session: PrivateSession; family: PrivateSessionFamily }> {
  const id = sessionId(token);
  const discovered = await read<PrivateSession>(conn, AUTH_KINDS.session, id);
  if (!validSession(discovered, id, projectId, true)) throw invalidSession();
  const family = await read<PrivateSessionFamily>(
    conn,
    AUTH_KINDS.sessionFamily,
    discovered.familyId,
    true
  );
  const session = await read<PrivateSession>(
    conn,
    AUTH_KINDS.session,
    id,
    true
  );
  if (
    !validSession(session, id, projectId, true) ||
    !sameSession(session, discovered) ||
    !validFamily(family, session, true)
  )
    throw invalidSession();
  return { session, family };
}
async function revokeFamilyIn(conn: Connection, family: PrivateSessionFamily) {
  if (family.revokedAt === null)
    await update(conn, AUTH_KINDS.sessionFamily, family.id, {
      ...family,
      revokedAt: Date.now(),
    });
}
async function retireSessionIn(conn: Connection, session: PrivateSession) {
  if (session.revokedAt === null)
    await update(conn, AUTH_KINDS.session, session.id, {
      ...session,
      revokedAt: Date.now(),
    });
}

/** No provider token is stored, so Firebase administrative revocation is bounded by this <=1h lease.
 * Cookie AND family revocation are rechecked after the user/mapping reads.
 * Firebase live checks happen on renewal; family tombstones have no expiry.
 */
export async function lookupSession(token: string): Promise<User | undefined> {
  const config = firebaseConfiguration();
  if (!config || !isToken(token)) return;
  const id = sessionId(token);
  const session = await read<PrivateSession>(
    database(),
    AUTH_KINDS.session,
    id
  );
  if (!validSession(session, id, config.projectId)) return;
  const family = await read<PrivateSessionFamily>(
    database(),
    AUTH_KINDS.sessionFamily,
    session.familyId
  );
  if (!validFamily(family, session)) return;
  const mappingId = firebaseIdentityId(session.subjectHash);
  const mapping = await read<FirebaseIdentity>(
    database(),
    AUTH_KINDS.firebaseIdentity,
    mappingId
  );
  if (
    !validMapping(mapping, mappingId, config.projectId, session.subjectHash) ||
    mapping.userId !== session.userId
  )
    return;
  const [user] = await database()
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);
  if (!nativeUser(user)) return;
  const latest = await read<PrivateSession>(database(), AUTH_KINDS.session, id);
  if (
    !validSession(latest, id, config.projectId) ||
    !sameSession(latest, session) ||
    latest.userId !== user.id
  )
    return;
  // Last read is the shared tombstone, including for a T minted just before
  // logout(S). A late HTTP Set-Cookie cannot make that family usable again.
  const latestFamily = await read<PrivateSessionFamily>(
    database(),
    AUTH_KINDS.sessionFamily,
    session.familyId
  );
  if (
    !validFamily(latestFamily, latest) ||
    latestFamily.createdAt !== family.createdAt ||
    firebaseConfiguration()?.projectId !== config.projectId
  )
    return;
  return user;
}
export async function revokeStoredSession(token: string): Promise<void> {
  if (!isToken(token)) throw invalidSession();
  await transaction<void>(async tx => {
    const config = firebaseConfiguration();
    if (!config) throw invalidSession();
    // Expired and rotation-retired S still identifies its immutable family.
    const { session, family } = await lockSessionFamily(
      tx,
      token,
      config.projectId
    );
    await revokeFamilyIn(tx, family);
    await retireSessionIn(tx, session);
    if (firebaseConfiguration()?.projectId !== config.projectId)
      throw invalidSession();
  });
}
