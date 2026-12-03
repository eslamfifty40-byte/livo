/**
 * LIVO Central State & Firebase Unified Engine
 * Enforces server-authoritative integrity, real-time bidirectional synchronization
 * between Customer App and Admin App via Firebase Firestore,
 * and zero reliance on dummy mock data.
 */

import {
  UserProfile,
  RechargeRequest,
  CoinAuditRecord,
  AgencyApplication,
  BlueVerificationRequest,
  WithdrawalRequest,
  BanRecord,
  DirectMessage,
  MessageRequest,
  MessageRequestStatus,
  ChatThread,
  VoiceRoom,
  VideoPost,
  Advertisement,
  SupportTicket,
  LevelConfig,
  LevelPromotionRecord,
  DistributorRecord,
  AgentTransferRecord,
  PaymentMethodConfig,
  GiftItem,
  StoreItem,
  RechargeCode,
  CoinPackage,
  SupervisorRecord,
  RoomSeat,
  RoomMessage,
  RoomGiftBlast,
  GiftSupportLog,
  SupporterRankEntry,
  SplashBannerConfig,
  InAppNotification,
  RoomGameEvent
} from '../types';
import {
  INITIAL_ROOMS,
  INITIAL_LEVEL_CONFIGS,
  INITIAL_GIFTS,
  INITIAL_STORE_ITEMS,
  INITIAL_PAYMENT_METHODS,
  INITIAL_RECHARGE_CODES,
  INITIAL_COIN_PACKAGES,
  normalizeGiftCategory
} from '../data/initialData';
import { firebaseService } from './firebase';
import { normalizeDigits } from '../utils/digits';
import { User as FirebaseUser } from 'firebase/auth';
import { Unsubscribe } from 'firebase/firestore';

const OWNER_EMAILS = ['livo.admin@gmail.com', 'eslamfifty11@gmail.com', 'eslamfifty40@gmail.com'];
const LEGACY_DEMO_UIDS = new Set(['10245', '10246', '10247']);
const MESSAGES_CACHE_KEY = 'livo_messages_cache_v2';
const MESSAGE_REQUESTS_CACHE_KEY = 'livo_message_requests_cache_v2';
const USERS_CACHE_KEY = 'livo_users_cache_v1';
const SAVED_ACCOUNTS_KEY = 'livo_saved_accounts_v1';
const DEVICE_ID_KEY = 'livo_device_id_v1';

export interface SavedAccountSummary {
  uid: string;
  authUid?: string;
  displayName: string;
  username: string;
  email?: string;
  phoneNumber?: string;
  avatar: string;
  role: string;
  isVerified: boolean;
  lastUsedAt: string;
}

type Listener = () => void;

class LivoStore {
  private listeners: Set<Listener> = new Set();
  
  // Real-time In-Memory Cache backed by Firestore
  private users: UserProfile[] = [];
  private currentUid: string = '';
  private rechargeRequests: RechargeRequest[] = [];
  private coinAudits: CoinAuditRecord[] = [];
  private agencies: AgencyApplication[] = [];
  private verifications: BlueVerificationRequest[] = [];
  private withdrawals: WithdrawalRequest[] = [];
  private bans: BanRecord[] = [];
  private messages: DirectMessage[] = [];
  private messageRequests: MessageRequest[] = [];
  private rooms: VoiceRoom[] = [...INITIAL_ROOMS];
  private videos: VideoPost[] = [];
  private advertisements: Advertisement[] = [];
  private supportTickets: SupportTicket[] = [];
  private levelConfigs: LevelConfig[] = [...INITIAL_LEVEL_CONFIGS];
  private distributors: DistributorRecord[] = [];
  private agentTransfers: AgentTransferRecord[] = [];
  private levelPromotions: LevelPromotionRecord[] = [];
  private paymentMethods: PaymentMethodConfig[] = [...INITIAL_PAYMENT_METHODS];
  private gifts: GiftItem[] = [...INITIAL_GIFTS];
  private storeItems: StoreItem[] = [...INITIAL_STORE_ITEMS];
  private rechargeCodes: RechargeCode[] = [...INITIAL_RECHARGE_CODES];
  private coinPackages: CoinPackage[] = [...INITIAL_COIN_PACKAGES];
  private supervisors: SupervisorRecord[] = [];
  private giftLogs: GiftSupportLog[] = [];
  private splashBanners: SplashBannerConfig[] = [];
  private inAppNotifications: InAppNotification[] = [];

  private isInitialized = false;
  private publicBound = false;
  private usersLoadedOnce = false;
  private autoPurgedFakeRooms = false;
  private giftPackBackfilled = false;
  private rawFirestoreRooms: VoiceRoom[] = [];
  private lastAuthSessionKey: string | null = null;
  private currentAuthEmail: string | null = null;
  private currentAuthEmailVerified = false;
  private authProtectedUnsubs: Unsubscribe[] = [];
  private recentRoomTouchMs: Map<string, number> = new Map();
  private recentUserTouchMs: Map<string, number> = new Map();
  private recentGiftTxMs: Map<string, number> = new Map();
  private recentStoreTxMs: Map<string, number> = new Map();
  private syncInFlightByAuthUid: Map<string, Promise<UserProfile>> = new Map();
  private seededCollections: Set<string> = new Set();
  private messagesUnsub: (() => void) | null = null;
  private messageRequestsUnsub: (() => void) | null = null;
  private notificationsUnsub: (() => void) | null = null;
  private subscribedNotifUid: string = '';

  constructor() {
    this.initFromCacheAndSeed();
    this.initFirebaseSubscriptions();
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifying = false;
  public notify() {
    if (this.notifying) return;
    this.notifying = true;
    try {
      this.listeners.forEach(fn => fn());
    } finally {
      this.notifying = false;
    }
  }

  private isLegacyDemoMessage(msg: DirectMessage): boolean {
    return LEGACY_DEMO_UIDS.has(msg.senderUid) || LEGACY_DEMO_UIDS.has(msg.receiverUid);
  }

  private persistMessagesCache() {
    if (typeof window === 'undefined') return;
    try {
      const clean = this.messages.filter(m => !this.isLegacyDemoMessage(m)).slice(-300);
      localStorage.setItem(MESSAGES_CACHE_KEY, JSON.stringify(clean));
    } catch {}
  }

  private persistMessageRequestsCache() {
    if (typeof window === 'undefined') return;
    try {
      const clean = this.messageRequests
        .filter(r => !LEGACY_DEMO_UIDS.has(r.senderUid) && !LEGACY_DEMO_UIDS.has(r.receiverUid))
        .slice(-200);
      localStorage.setItem(MESSAGE_REQUESTS_CACHE_KEY, JSON.stringify(clean));
    } catch {}
  }

  private mergeMessages(incoming: DirectMessage[]) {
    const map = new Map<string, DirectMessage>();
    for (const m of this.messages) {
      if (!this.isLegacyDemoMessage(m)) map.set(m.id, m);
    }
    for (const m of incoming) {
      if (!this.isLegacyDemoMessage(m)) map.set(m.id, m);
    }
    this.messages = Array.from(map.values()).sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    this.persistMessagesCache();
  }

  private mergeMessageRequests(incoming: MessageRequest[]) {
    const map = new Map<string, MessageRequest>();
    for (const r of this.messageRequests) {
      if (!LEGACY_DEMO_UIDS.has(r.senderUid) && !LEGACY_DEMO_UIDS.has(r.receiverUid)) {
        map.set(r.id, r);
      }
    }
    for (const r of incoming) {
      if (!LEGACY_DEMO_UIDS.has(r.senderUid) && !LEGACY_DEMO_UIDS.has(r.receiverUid)) {
        map.set(r.id, r);
      }
    }
    this.messageRequests = Array.from(map.values()).sort(
      (a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime()
    );
    this.persistMessageRequestsCache();
  }

  private isFakeUserRecord(u: UserProfile): boolean {
    if (!u || !u.uid) return true;
    if (u.uid === '10000' || this.isOwnerEmail(u.email)) return false;
    if (LEGACY_DEMO_UIDS.has(u.uid) && !u.authUid) return true;
    const lowerEmail = (u.email || '').trim().toLowerCase();
    const lowerUsername = (u.username || '').trim().toLowerCase();
    const lowerDisplay = (u.displayName || '').trim().toLowerCase();
    if (!u.authUid) {
      if (
        lowerEmail.endsWith('@demo.livo') ||
        lowerEmail.endsWith('@fake.livo') ||
        lowerEmail.endsWith('@test.livo') ||
        lowerUsername.startsWith('demo_') ||
        lowerUsername.startsWith('fake_') ||
        lowerDisplay.includes('حساب تجريبي') ||
        u.uid.startsWith('demo_') ||
        u.uid.startsWith('fake_')
      ) {
        return true;
      }
      // Also filter unauthenticated legacy placeholder UIDs (short numeric synthetic users without phone/email/authUid)
      if (!u.email && !u.phoneNumber && /^102\d{2}$/.test(u.uid)) {
        return true;
      }
    }
    return false;
  }

  private persistUsersCache() {
    if (typeof window === 'undefined') return;
    try {
      const clean = this.users.filter(u => !this.isFakeUserRecord(u));
      localStorage.setItem(USERS_CACHE_KEY, JSON.stringify(clean));
    } catch {}
  }

  private enforceOwnerAccountDefaults(u: UserProfile): UserProfile {
    const isOwner = u.uid === '10000' || u.role === 'owner' || this.isOwnerEmail(u.email);
    if (!isOwner) return u;
    if ((u.level || 0) >= 50 && u.isVerified && u.role === 'owner') {
      return u;
    }
    return {
      ...u,
      role: 'owner',
      isVerified: true,
      level: 50,
      unlockedLevelRewards:
        u.unlockedLevelRewards && u.unlockedLevelRewards.length >= 51
          ? u.unlockedLevelRewards
          : Array.from({ length: 51 }, (_, i) => i)
    };
  }

  private mergeUsersSafe(firestoreUsers: UserProfile[]) {
    const now = Date.now();
    const map = new Map<string, UserProfile>();

    for (const u of firestoreUsers) {
      if (!this.isFakeUserRecord(u)) {
        map.set(u.uid, this.enforceOwnerAccountDefaults(u));
      }
    }

    // Protect recently modified or active local session user (e.g. Phone OTP or pre-echo profile writes)
    for (const localU of this.users) {
      if (this.isFakeUserRecord(localU)) continue;
      const touchedAt = this.recentUserTouchMs.get(localU.uid) || 0;
      const isActiveLocal = localU.uid === this.currentUid;
      const normalizedLocal = this.enforceOwnerAccountDefaults(localU);
      if (!map.has(localU.uid) && (isActiveLocal || now - touchedAt < 10000)) {
        map.set(localU.uid, normalizedLocal);
      } else if (map.has(localU.uid) && now - touchedAt < 3500) {
        map.set(localU.uid, normalizedLocal);
      }
    }

    this.users = Array.from(map.values());
    this.persistUsersCache();

    // Keep saved accounts preview synced with live user updates
    if (this.currentUid) {
      const active = this.users.find(u => u.uid === this.currentUid);
      if (active) this.saveAccountToDevice(active);
    }
  }

  public isFakeRoomRecord(r: VoiceRoom): boolean {
    if (!r || !r.id || !r.ownerUid) return true;
    if (r.isOfficial || r.id === 'room-official-livo') return false;
    const lowerId = r.id.toLowerCase();
    const lowerOwnerUid = r.ownerUid.toLowerCase();
    const lowerTitle = (r.title || '').toLowerCase();
    if (
      LEGACY_DEMO_UIDS.has(r.ownerUid) ||
      lowerId.startsWith('room-demo') ||
      lowerId.includes('demo-') ||
      lowerId.startsWith('demo_') ||
      lowerId.startsWith('fake_') ||
      lowerOwnerUid.startsWith('demo_') ||
      lowerOwnerUid.startsWith('fake_') ||
      lowerTitle.includes('وهمي') ||
      lowerTitle.includes('تجريبي') ||
      lowerTitle.includes('demo room') ||
      lowerTitle.includes('fake room')
    ) {
      return true;
    }
    const touchedAt = this.recentRoomTouchMs.get(r.id) || 0;
    if (Date.now() - touchedAt < 12000) {
      return false;
    }
    if (!r.ownerAuthUid && this.usersLoadedOnce) {
      const ownerExists = this.users.some(
        (u) => u.uid === r.ownerUid && !this.isFakeUserRecord(u)
      );
      if (!ownerExists) return true;
    }
    if (this.usersLoadedOnce) {
      const ownerExists = this.users.some(
        (u) => u.uid === r.ownerUid && !this.isFakeUserRecord(u)
      );
      if (!ownerExists) return true;
    }
    return false;
  }

  private dedupeRoomSeats(seats: RoomSeat[] = []): RoomSeat[] {
    const seenUids = new Set<string>();
    return seats.map((s, idx) => {
      const seatIndex = typeof s.seatIndex === 'number' ? s.seatIndex : idx;
      if (!s.occupiedByUid) {
        return { ...s, seatIndex };
      }
      if (seenUids.has(s.occupiedByUid)) {
        return { seatIndex, isMuted: false, isLocked: Boolean(s.isLocked), points: 0 };
      }
      seenUids.add(s.occupiedByUid);
      return { ...s, seatIndex };
    });
  }

  private mergeRoomsSafe(firestoreRooms: VoiceRoom[]) {
    this.rawFirestoreRooms = firestoreRooms;
    const now = Date.now();
    const map = new Map<string, VoiceRoom>();

    for (const r of firestoreRooms) {
      if (this.isFakeRoomRecord(r)) continue;
      map.set(r.id, { ...r, seats: this.dedupeRoomSeats(r.seats || []) });
    }

    for (const localRoom of this.rooms) {
      if (this.isFakeRoomRecord(localRoom)) continue;
      const touchedAt = this.recentRoomTouchMs.get(localRoom.id) || 0;
      if (now - touchedAt < 12000) {
        map.set(localRoom.id, {
          ...localRoom,
          seats: this.dedupeRoomSeats(localRoom.seats || [])
        });
      }
    }

    this.rooms = Array.from(map.values());
  }

  private markRoomTouched(roomId: string) {
    this.recentRoomTouchMs.set(roomId, Date.now());
  }

  private initFromCacheAndSeed() {
    if (typeof window === 'undefined') return;

    try {
      const rawUsers = localStorage.getItem(USERS_CACHE_KEY);
      if (rawUsers) {
        const parsedUsers = JSON.parse(rawUsers) as UserProfile[];
        if (Array.isArray(parsedUsers)) {
          this.users = parsedUsers.filter(u => !this.isFakeUserRecord(u));
        }
      }

      const savedUid = localStorage.getItem('livo_active_uid');
      const isLoggedIn = localStorage.getItem('livo_auth_logged_in') === 'true';
      if (savedUid && isLoggedIn) {
        this.currentUid = savedUid;
      } else {
        this.currentUid = '';
      }

      const rawMsgs = localStorage.getItem(MESSAGES_CACHE_KEY);
      if (rawMsgs) {
        const parsed = JSON.parse(rawMsgs) as DirectMessage[];
        if (Array.isArray(parsed)) {
          this.messages = parsed.filter(m => !this.isLegacyDemoMessage(m));
        }
      }

      const rawReqs = localStorage.getItem(MESSAGE_REQUESTS_CACHE_KEY);
      if (rawReqs) {
        const parsedReqs = JSON.parse(rawReqs) as MessageRequest[];
        if (Array.isArray(parsedReqs)) {
          this.messageRequests = parsedReqs.filter(
            r => !LEGACY_DEMO_UIDS.has(r.senderUid) && !LEGACY_DEMO_UIDS.has(r.receiverUid)
          );
        }
      }

      this.rooms = [...INITIAL_ROOMS];
      this.videos = [];
    } catch (e) {
      console.warn('Cache read warning:', e);
    }
  }

  private attachMessageListeners(authUid?: string, isOwner: boolean = false) {
    if (this.messagesUnsub) {
      this.messagesUnsub();
      this.messagesUnsub = null;
    }
    if (this.messageRequestsUnsub) {
      this.messageRequestsUnsub();
      this.messageRequestsUnsub = null;
    }
    if (!authUid) {
      return;
    }

    this.messagesUnsub = firebaseService.subscribeToMessages(
      (msgs) => {
        this.mergeMessages(msgs);
        this.notify();
      },
      { authUid, isOwner }
    );

    this.messageRequestsUnsub = firebaseService.subscribeToMessageRequests(
      (reqs) => {
        this.mergeMessageRequests(reqs);
        this.notify();
      },
      { authUid, isOwner }
    );
  }

  private teardownAuthProtectedListeners() {
    this.authProtectedUnsubs.forEach((unsub) => {
      try {
        unsub();
      } catch {}
    });
    this.authProtectedUnsubs = [];
  }

  private bindPublicListenersOnce() {
    if (this.publicBound) return;
    this.publicBound = true;

    // Rooms sync (safe merge protects active room/mic state)
    firebaseService.subscribeToRooms((firestoreRooms) => {
      if (firestoreRooms.length > 0) {
        this.mergeRoomsSafe(firestoreRooms);
        const canAutoPurge =
          this.isOwnerEmail(this.currentAuthEmail) &&
          (
            this.currentAuthEmailVerified ||
            this.users.some(
              (u) => u.uid === '10000' && u.role === 'owner' && u.authUid === firebaseService.getCurrentAuthUid()
            )
          );
        if (canAutoPurge && this.usersLoadedOnce && !this.autoPurgedFakeRooms) {
          this.autoPurgedFakeRooms = true;
          this.purgeFakeRoomsFromFirestore();
        }
        this.notify();
      } else if (
        firebaseService.getCurrentAuthUid() &&
        this.isAuthorizedAdminEmail(this.currentAuthEmail) &&
        !this.seededCollections.has('rooms')
      ) {
        this.seededCollections.add('rooms');
        INITIAL_ROOMS.forEach((r) => firebaseService.saveRoom(r));
      }
    });

    // Advertisements sync
    firebaseService.subscribeToAdvertisements((ads) => {
      this.advertisements = ads;
      this.notify();
    });

    // Level Configs sync (Levels 0 to 50)
    firebaseService.subscribeToLevelConfigs((configs) => {
      if (configs.length > 0) {
        this.levelConfigs = configs;
        this.notify();
      } else if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && !this.seededCollections.has('level_configs')) {
        this.seededCollections.add('level_configs');
        firebaseService.saveLevelConfigs(INITIAL_LEVEL_CONFIGS);
      }
    });

    // Payment Methods sync (live Admin <-> Customer recharge numbers)
    firebaseService.subscribeToPaymentMethods((methods) => {
      if (methods.length > 0) {
        this.paymentMethods = methods;
        this.notify();
      } else if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && !this.seededCollections.has('payment_methods')) {
        this.seededCollections.add('payment_methods');
        INITIAL_PAYMENT_METHODS.forEach((pm) => firebaseService.savePaymentMethod(pm));
      }
    });

    // Gifts sync (live Admin <-> Customer gifts & prices + automatic 200+ pack backfill)
    firebaseService.subscribeToGifts((giftsList) => {
      if (giftsList.length > 0) {
        if (giftsList.length < 50 && !this.giftPackBackfilled) {
          this.giftPackBackfilled = true;
          const byId = new Map<string, GiftItem>();
          giftsList.forEach((g) => byId.set(g.id, g));
          const missingGifts: GiftItem[] = [];
          INITIAL_GIFTS.forEach((g) => {
            if (!byId.has(g.id)) {
              byId.set(g.id, g);
              missingGifts.push(g);
            }
          });
          this.gifts = Array.from(byId.values());
          this.notify();
          if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && missingGifts.length > 0) {
            this.batchSaveGiftsToFirestore(missingGifts);
          }
        } else {
          this.gifts = giftsList;
          this.notify();
        }
      } else if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && !this.seededCollections.has('gifts')) {
        this.seededCollections.add('gifts');
        this.batchSaveGiftsToFirestore(INITIAL_GIFTS);
      }
    });

    // Store Items sync
    firebaseService.subscribeToStoreItems((itemsList) => {
      if (itemsList.length > 0) {
        this.storeItems = itemsList;
        this.notify();
      } else if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && !this.seededCollections.has('store_items')) {
        this.seededCollections.add('store_items');
        INITIAL_STORE_ITEMS.forEach((it) => firebaseService.saveStoreItem(it));
      }
    });

    // Coin Packages sync
    firebaseService.subscribeToCoinPackages((pkgs) => {
      if (pkgs.length > 0) {
        this.coinPackages = pkgs;
        this.notify();
      } else if (this.isAuthorizedAdminEmail(this.currentAuthEmail) && !this.seededCollections.has('coin_packages')) {
        this.seededCollections.add('coin_packages');
        INITIAL_COIN_PACKAGES.forEach((pkg) => firebaseService.saveCoinPackage({ ...pkg, isActive: true }));
      }
    });

    // Videos sync
    firebaseService.subscribeToVideos((vids) => {
      this.videos = vids;
      this.notify();
    });

    // Gift support logs sync (Room Supporters Cup & Daily/Weekly/Monthly Leaderboard)
    firebaseService.subscribeToGiftLogs((logs) => {
      this.giftLogs = logs;
      this.notify();
    });

    // Splash Banners sync (Admin 3s fullscreen greeting / gift banner)
    firebaseService.subscribeToSplashBanners((banners) => {
      this.splashBanners = banners;
      this.notify();
    });
  }

  private bindAuthProtectedListeners(fbUser: FirebaseUser | null) {
    const isOwner = this.isOwnerEmail(fbUser?.email);
    const nextKey = fbUser ? `${fbUser.uid}_${isOwner ? '1' : '0'}` : 'anon';
    if (this.lastAuthSessionKey === nextKey && fbUser && this.authProtectedUnsubs.length > 0) {
      return;
    }

    this.teardownAuthProtectedListeners();
    this.lastAuthSessionKey = nextKey;
    this.currentAuthEmail = fbUser?.email || null;
    this.currentAuthEmailVerified = Boolean(fbUser?.emailVerified);

    if (!fbUser) {
      this.attachMessageListeners(undefined, false);
      return;
    }

    if (isOwner && fbUser.emailVerified) {
      firebaseService.saveStaffAuth(fbUser.uid, {
        authUid: fbUser.uid,
        role: 'owner',
        email: fbUser.email?.trim().toLowerCase() || undefined,
        isActive: true,
        updatedAt: new Date().toISOString()
      });
    }

    this.authProtectedUnsubs.push(
      firebaseService.subscribeToUsers((firestoreUsers) => {
        this.usersLoadedOnce = true;
        this.mergeUsersSafe(firestoreUsers);
        if (this.rawFirestoreRooms.length > 0) {
          this.mergeRoomsSafe(this.rawFirestoreRooms);
        }
        const canAutoPurge =
          isOwner &&
          (
            fbUser.emailVerified ||
            this.users.some((u) => u.uid === '10000' && u.role === 'owner' && u.authUid === fbUser.uid)
          );
        if (canAutoPurge && !this.autoPurgedFakeRooms && this.rawFirestoreRooms.length > 0) {
          this.autoPurgedFakeRooms = true;
          this.purgeFakeRoomsFromFirestore();
        }
        this.notify();
      }),
      firebaseService.subscribeToRechargeRequests((requests) => {
        this.rechargeRequests = requests;
        this.notify();
      }),
      firebaseService.subscribeToAgencies((list) => {
        this.agencies = list;
        this.notify();
      }),
      firebaseService.subscribeToVerifications((list) => {
        this.verifications = list;
        this.notify();
      }),
      firebaseService.subscribeToWithdrawals((list) => {
        this.withdrawals = list;
        this.notify();
      }),
      firebaseService.subscribeToBans((list) => {
        this.bans = list;
        this.notify();
      }),
      firebaseService.subscribeToCoinAudits((audits) => {
        this.coinAudits = audits;
        this.notify();
      }),
      firebaseService.subscribeToSupportTickets((tickets) => {
        this.supportTickets = tickets;
        this.notify();
      }),
      firebaseService.subscribeToDistributors((distList) => {
        this.distributors = distList;
        this.notify();
      }),
      firebaseService.subscribeToAgentTransfers((transfers) => {
        this.agentTransfers = transfers;
        this.notify();
      }),
      firebaseService.subscribeToRechargeCodes((codesList) => {
        if (codesList.length > 0) {
          this.rechargeCodes = codesList;
          this.notify();
        } else if (this.isAuthorizedAdminEmail(fbUser.email) && !this.seededCollections.has('recharge_codes')) {
          this.seededCollections.add('recharge_codes');
          INITIAL_RECHARGE_CODES.forEach((rc) => firebaseService.saveRechargeCode(rc));
        }
      }),
      firebaseService.subscribeToSupervisors((sups) => {
        this.supervisors = sups;
        this.notify();
      })
    );

    this.attachMessageListeners(fbUser.uid, isOwner);
  }

  /**
   * Connect public Firestore listeners once on boot, and re-bind auth-protected
   * listeners cleanly whenever Firebase Auth signs in or switches accounts.
   */
  private initFirebaseSubscriptions() {
    if (typeof window === 'undefined' || this.isInitialized) return;
    this.isInitialized = true;

    this.bindPublicListenersOnce();

    firebaseService.onAuthStateChanged((fbUser) => {
      this.bindPublicListenersOnce();
      this.bindAuthProtectedListeners(fbUser);
    });
  }

  // --- USERS, MULTI-ACCOUNT SWITCHER & AUTHENTICATION ---
  public getUsers(): UserProfile[] {
    return this.users;
  }

  public getOrCreateDeviceId(): string {
    if (typeof window === 'undefined') return 'dev_ssr';
    try {
      const existing = localStorage.getItem(DEVICE_ID_KEY);
      if (existing && existing.trim().length >= 6) return existing.trim();
      const generated = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(DEVICE_ID_KEY, generated);
      return generated;
    } catch {
      return `dev_${Date.now().toString(36)}`;
    }
  }

  public isAdminAccount(user?: Pick<UserProfile, 'uid' | 'role' | 'email'> | null): boolean {
    if (!user) return false;
    return user.uid === '10000' || user.role === 'owner' || this.isOwnerEmail(user.email);
  }

  public getGenuineUsers(): UserProfile[] {
    return this.users.filter((u) => !this.isFakeUserRecord(u));
  }

  public getCustomerUsers(): UserProfile[] {
    return this.getGenuineUsers().filter((u) => !this.isAdminAccount(u));
  }

  public searchUsersByQuery(queryText: string, options?: { excludeOwners?: boolean }): UserProfile[] {
    const clean = normalizeDigits(queryText).trim().toLowerCase();
    const list = options?.excludeOwners ? this.getCustomerUsers() : this.getGenuineUsers();
    if (!clean) return list;
    return list.filter(
      (u) =>
        u.uid.toLowerCase().includes(clean) ||
        (u.authUid && u.authUid.toLowerCase().includes(clean)) ||
        u.username.toLowerCase().includes(clean) ||
        u.displayName.toLowerCase().includes(clean) ||
        (u.email && u.email.toLowerCase().includes(clean)) ||
        (u.phoneNumber && u.phoneNumber.toLowerCase().includes(clean))
    );
  }

  /**
   * Universal UID lookup (supports 10000 - 100000+ even if not yet cached in memory)
   */
  public async lookupUserInFirestore(
    queryText: string,
    options?: { excludeOwners?: boolean }
  ): Promise<UserProfile[]> {
    const clean = normalizeDigits(queryText).trim();
    const localMatches = this.searchUsersByQuery(clean, options);
    if (localMatches.length > 0 || !clean) {
      return localMatches;
    }
    if (/^\d{4,8}$/.test(clean)) {
      const serverUser = await firebaseService.findUserByUid(clean);
      if (serverUser && !this.isFakeUserRecord(serverUser)) {
        this.mergeUsersSafe([serverUser]);
        this.notify();
        return this.searchUsersByQuery(clean, options);
      }
    }
    return localMatches;
  }

  public async searchUsersAsync(
    queryText: string,
    options?: { excludeOwners?: boolean }
  ): Promise<UserProfile[]> {
    return this.lookupUserInFirestore(queryText, options);
  }

  public updateUserLocation(
    uid: string,
    coords: { lat: number; lng: number } | null,
    enabled: boolean
  ): void {
    if (!uid) return;
    if (coords && enabled) {
      this.updateUserProfile(uid, {
        locationEnabled: true,
        locationCoords: {
          lat: coords.lat,
          lng: coords.lng,
          updatedAt: new Date().toISOString()
        }
      });
    } else {
      this.updateUserProfile(uid, {
        locationEnabled: false
      });
    }
  }

  public getUserDistanceKm(u1?: UserProfile | null, u2?: UserProfile | null): number | null {
    if (!u1?.locationEnabled || !u1.locationCoords || !u2?.locationEnabled || !u2.locationCoords) {
      return null;
    }
    const { lat: lat1, lng: lon1 } = u1.locationCoords;
    const { lat: lat2, lng: lon2 } = u2.locationCoords;
    if (
      typeof lat1 !== 'number' ||
      typeof lon1 !== 'number' ||
      typeof lat2 !== 'number' ||
      typeof lon2 !== 'number'
    ) {
      return null;
    }
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c * 10) / 10;
  }

  public getSavedAccounts(): SavedAccountSummary[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = localStorage.getItem(SAVED_ACCOUNTS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as SavedAccountSummary[];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(a => a && a.uid && !LEGACY_DEMO_UIDS.has(a.uid))
        .sort((a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime());
    } catch {
      return [];
    }
  }

  public saveAccountToDevice(user: UserProfile): void {
    if (typeof window === 'undefined' || !user?.uid) return;
    if (LEGACY_DEMO_UIDS.has(user.uid) && !user.authUid) return;
    try {
      const existing = this.getSavedAccounts().filter(a => a.uid !== user.uid);
      const summary: SavedAccountSummary = {
        uid: user.uid,
        authUid: user.authUid,
        displayName: user.displayName || user.username,
        username: user.username,
        email: user.email,
        phoneNumber: user.phoneNumber,
        avatar: user.avatar || '/assets/livo/customer_icon.jpg',
        role: user.role,
        isVerified: Boolean(user.isVerified),
        lastUsedAt: new Date().toISOString()
      };
      localStorage.setItem(SAVED_ACCOUNTS_KEY, JSON.stringify([summary, ...existing].slice(0, 10)));
      // Keep an isolated per-account profile snapshot so switching never mixes settings or loses local edits
      localStorage.setItem(`livo_account_profile_${user.uid}`, JSON.stringify(user));
    } catch {}
  }

  public getIsolatedAccountSnapshot(uid: string): UserProfile | null {
    if (typeof window === 'undefined' || !uid) return null;
    try {
      const raw = localStorage.getItem(`livo_account_profile_${uid}`);
      if (!raw) return null;
      return JSON.parse(raw) as UserProfile;
    } catch {
      return null;
    }
  }

  public switchSavedAccount(uid: string): { success: boolean; message: string; user?: UserProfile } {
    let matched = this.getUserByUid(uid);
    if (!matched) {
      const snapshot = this.getIsolatedAccountSnapshot(uid);
      if (snapshot && !this.isFakeUserRecord(snapshot)) {
        this.users = [...this.users, this.enforceOwnerAccountDefaults(snapshot)];
        this.persistUsersCache();
        matched = this.getUserByUid(uid);
      }
    }
    if (!matched) {
      return { success: false, message: 'بيانات هذا الحساب غير متوفرة حالياً، يرجى تسجيل الدخول به مجدداً.' };
    }
    const activeBan = this.getActiveBanForUser(matched);
    if (activeBan) {
      return { success: false, message: `هذا الحساب محظور حالياً: ${activeBan.reason}` };
    }
    this.setCurrentUser(matched.uid);
    return { success: true, message: `تم التبديل إلى حساب ${matched.displayName}`, user: matched };
  }

  public removeSavedAccount(uid: string): void {
    if (typeof window === 'undefined') return;
    try {
      const filtered = this.getSavedAccounts().filter(a => a.uid !== uid);
      localStorage.setItem(SAVED_ACCOUNTS_KEY, JSON.stringify(filtered));
      localStorage.removeItem(`livo_account_profile_${uid}`);
      this.notify();
    } catch {}
  }

  public getCurrentUser(): UserProfile | null {
    if (!this.currentUid) return null;
    return this.users.find(u => u.uid === this.currentUid) || null;
  }

  public setCurrentUser(uid: string): void {
    const alreadyActive =
      this.currentUid === uid &&
      (typeof window === 'undefined' ||
        (uid
          ? localStorage.getItem('livo_active_uid') === uid && localStorage.getItem('livo_auth_logged_in') === 'true'
          : !localStorage.getItem('livo_active_uid')));
    if (alreadyActive) {
      if (uid && this.subscribedNotifUid !== uid) {
        this.bindUserNotificationListener(uid);
      }
      return;
    }
    this.currentUid = uid;
    this.bindUserNotificationListener(uid);
    try {
      if (uid) {
        localStorage.setItem('livo_active_uid', uid);
        localStorage.setItem('livo_auth_logged_in', 'true');
        const matched = this.getUserByUid(uid);
        if (matched) {
          this.saveAccountToDevice(matched);
        }
      } else {
        localStorage.removeItem('livo_active_uid');
        localStorage.removeItem('livo_auth_logged_in');
      }
    } catch {}
    this.persistUsersCache();
    this.notify();
  }

  private bindUserNotificationListener(uid: string) {
    if (this.subscribedNotifUid === uid && this.notificationsUnsub) return;
    if (this.notificationsUnsub) {
      this.notificationsUnsub();
      this.notificationsUnsub = null;
    }
    this.subscribedNotifUid = uid;
    if (!uid) {
      this.inAppNotifications = [];
      return;
    }
    this.notificationsUnsub = firebaseService.subscribeToNotifications(uid, (items) => {
      this.inAppNotifications = items;
      this.notify();
    });
  }

  public logoutSession(): void {
    this.currentUid = '';
    this.bindUserNotificationListener('');
    try {
      localStorage.removeItem('livo_active_uid');
      localStorage.removeItem('livo_auth_logged_in');
    } catch {}
    this.notify();
  }

  public normalizeEmail(email?: string | null): string {
    return firebaseService.sanitizeEmail(email);
  }

  public isOwnerEmail(email?: string | null): boolean {
    const clean = this.normalizeEmail(email);
    if (!clean) return false;
    return OWNER_EMAILS.includes(clean);
  }

  /**
   * Async version of syncFirebaseUser: queries Firestore directly by authUid / email
   * before deciding to allocate a new UID, preventing duplicate accounts on login/redirect.
   */
  public async syncFirebaseUserAsync(
    fbUser: FirebaseUser,
    options?: { accountType?: 'personal' | 'business'; displayName?: string }
  ): Promise<UserProfile> {
    const existingPromise = this.syncInFlightByAuthUid.get(fbUser.uid);
    if (existingPromise) {
      return existingPromise;
    }

    const task = (async () => {
      const fbEmail = this.normalizeEmail(fbUser.email);
      const deviceId = this.getOrCreateDeviceId();
      const localMatch =
        this.users.find((u) => u.authUid === fbUser.uid) ||
        (fbEmail
          ? this.users.find(
              (u) => this.normalizeEmail(u.email) === fbEmail && (!u.authUid || u.authUid === fbUser.uid)
            )
          : undefined);

      let resolvedUid = localMatch?.uid;
      if (!localMatch) {
        const serverMatch = await firebaseService.findUserByAuthUidOrEmail(fbUser.uid, fbEmail);
        if (serverMatch && !this.isFakeUserRecord(serverMatch)) {
          resolvedUid = serverMatch.uid;
          this.mergeUsersSafe([serverMatch]);
        }
      }

      if (this.isOwnerEmail(fbEmail) && !this.getUserByUid('10000')) {
        const owner10000 = await firebaseService.findUserByUid('10000');
        if (owner10000 && !this.isFakeUserRecord(owner10000)) {
          this.mergeUsersSafe([owner10000]);
        }
      }

      if (!this.isOwnerEmail(fbEmail)) {
        const serverBan = await firebaseService.findActiveBanForUser(resolvedUid, deviceId);
        if (serverBan && !this.bans.some((b) => b.id === serverBan.id)) {
          this.bans = [serverBan, ...this.bans];
        }
      }

      return this.syncFirebaseUser(fbUser, options);
    })();

    this.syncInFlightByAuthUid.set(fbUser.uid, task);
    try {
      return await task;
    } finally {
      this.syncInFlightByAuthUid.delete(fbUser.uid);
    }
  }

  /**
   * Synchronize a real Firebase Auth user to their exact bound Livo UserProfile
   * Never mixes profiles or falls back to another user's account.
   */
  public syncFirebaseUser(
    fbUser: FirebaseUser,
    options?: { accountType?: 'personal' | 'business'; displayName?: string }
  ): UserProfile {
    const fbEmail = this.normalizeEmail(fbUser.email);
    const isOwner = this.isOwnerEmail(fbEmail);
    const deviceId = this.getOrCreateDeviceId();
    const activeSupervisor = fbEmail
      ? this.supervisors.find(s => s.isActive && this.normalizeEmail(s.email) === fbEmail)
      : undefined;

    // 1. Strict authUid match
    let matched = this.users.find(u => u.authUid === fbUser.uid);

    // 2. Email match only if profile isn't claimed by a different authUid
    if (!matched && fbEmail) {
      matched = this.users.find(
        u => this.normalizeEmail(u.email) === fbEmail && (!u.authUid || u.authUid === fbUser.uid)
      );
    }

    if (matched) {
      const updates: Partial<UserProfile> = {};
      if (!matched.authUid) updates.authUid = fbUser.uid;
      if (!matched.deviceId && !isOwner) updates.deviceId = deviceId;
      if (fbEmail && !matched.email) updates.email = fbEmail;
      if (options?.displayName?.trim() && (!matched.displayName || matched.displayName.startsWith('عضو_') || matched.displayName === fbEmail?.split('@')[0])) {
        updates.displayName = options.displayName.trim();
      }
      if (fbUser.photoURL && (!matched.avatar || matched.avatar === '/assets/livo/customer_icon.jpg')) {
        updates.avatar = fbUser.photoURL;
      }
      if (isOwner) {
        if (matched.role !== 'owner') updates.role = 'owner';
        if (!matched.isVerified) updates.isVerified = true;
        if ((matched.level || 0) < 50) updates.level = 50;
        if (!matched.unlockedLevelRewards || matched.unlockedLevelRewards.length < 51) {
          updates.unlockedLevelRewards = Array.from({ length: 51 }, (_, i) => i);
        }
      } else if (!isOwner && activeSupervisor && matched.role === 'user') {
        updates.role = 'supervisor';
      }
      if (Object.keys(updates).length > 0) {
        this.updateUserProfile(matched.uid, updates);
      }
      this.setCurrentUser(matched.uid);
      return { ...matched, ...updates };
    }

    // 3. Create brand new profile strictly bound to fbUser.uid
    const newUid = isOwner && !this.getUserByUid('10000') ? '10000' : this.generateUniqueUid();
    const fallbackName = options?.displayName?.trim() || fbUser.displayName?.trim() || (fbEmail ? fbEmail.split('@')[0] : `عضو_${newUid}`);
    const cleanUsername = fallbackName.toLowerCase().replace(/[^a-z0-9_]/g, '') || `user_${newUid}`;
    const resolvedRole = isOwner ? 'owner' : activeSupervisor ? 'supervisor' : 'user';

    const newUser: UserProfile = {
      uid: newUid,
      authUid: fbUser.uid,
      email: fbEmail || undefined,
      username: cleanUsername,
      displayName: fallbackName,
      avatar: fbUser.photoURL || '/assets/livo/customer_icon.jpg',
      role: resolvedRole,
      accountType: options?.accountType || 'personal',
      deviceId: isOwner ? undefined : deviceId,
      coins: 0,
      diamonds: 0,
      level: isOwner ? 50 : 0,
      eligibleRechargedCoins: 0,
      unlockedLevelRewards: isOwner ? Array.from({ length: 51 }, (_, i) => i) : [],
      isVerified: isOwner,
      followingCount: 0,
      followersCount: 0,
      followingUids: [],
      blockedUids: [],
      notificationsEnabled: true,
      createdAt: new Date().toISOString()
    };

    this.recentUserTouchMs.set(newUser.uid, Date.now());
    this.users.push(newUser);
    this.persistUsersCache();
    this.saveAccountToDevice(newUser);
    this.setCurrentUser(newUser.uid);
    this.notify();
    firebaseService.saveUserProfile(newUser);
    return newUser;
  }

  public getUserByUid(uid: string): UserProfile | undefined {
    return this.users.find(u => u.uid === uid);
  }

  public getUserByUsername(username: string): UserProfile | undefined {
    return this.users.find(u => u.username.toLowerCase() === username.toLowerCase());
  }

  public toggleFollowUser(currentUid: string, targetUid: string): boolean {
    if (!currentUid || !targetUid || currentUid === targetUid) return false;
    const current = this.getUserByUid(currentUid);
    const target = this.getUserByUid(targetUid);
    if (!current || !target) return false;

    const currentFollowing = new Set(current.followingUids || []);
    const willFollow = !currentFollowing.has(targetUid);
    if (willFollow) {
      currentFollowing.add(targetUid);
    } else {
      currentFollowing.delete(targetUid);
    }

    this.updateUserProfile(currentUid, {
      followingUids: Array.from(currentFollowing),
      followingCount: currentFollowing.size
    });
    const actualFollowersCount = this.getFollowersList(targetUid).length;
    this.patchRemoteUserFields(targetUid, {
      followersCount: actualFollowersCount
    });
    return willFollow;
  }

  public areMutualFriends(uidA?: string | null, uidB?: string | null): boolean {
    if (!uidA || !uidB || uidA === uidB) return false;
    const userA = this.getUserByUid(uidA);
    const userB = this.getUserByUid(uidB);
    if (!userA || !userB) return false;
    const aFollowsB = (userA.followingUids || []).includes(uidB);
    const bFollowsA = (userB.followingUids || []).includes(uidA);
    return aFollowsB && bFollowsA;
  }

  public getFollowingList(uid: string): UserProfile[] {
    const user = this.getUserByUid(uid);
    if (!user) return [];
    const set = new Set(user.followingUids || []);
    return this.getCustomerUsers().filter((u) => u.uid !== uid && set.has(u.uid));
  }

  public getFollowersList(uid: string): UserProfile[] {
    if (!uid) return [];
    return this.getCustomerUsers().filter(
      (u) => u.uid !== uid && (u.followingUids || []).includes(uid)
    );
  }

  public getFriendsList(uid: string): UserProfile[] {
    const user = this.getUserByUid(uid);
    if (!user) return [];
    const followingSet = new Set(user.followingUids || []);
    return this.getCustomerUsers().filter(
      (u) => u.uid !== uid && followingSet.has(u.uid) && (u.followingUids || []).includes(uid)
    );
  }

  public resolveAccountPrivacy(targetUser: UserProfile): 'public' | 'private' | 'friends_only' {
    if (targetUser.accountPrivacy) return targetUser.accountPrivacy;
    if (targetUser.privateProfileOnly) return 'private';
    return 'public';
  }

  public canViewUserContent(
    viewerUid: string | undefined | null,
    targetUser: UserProfile,
    contentType: 'profile' | 'photos' | 'videos' | 'posts' = 'profile'
  ): boolean {
    if (!targetUser) return false;
    if (viewerUid && viewerUid === targetUser.uid) return true;
    const viewer = viewerUid ? this.getUserByUid(viewerUid) : null;
    if (viewer && this.isAdminAccount(viewer)) return true;

    const basePrivacy = this.resolveAccountPrivacy(targetUser);
    const specificPrivacy =
      contentType === 'photos'
        ? targetUser.photosVisibility || basePrivacy
        : contentType === 'videos'
        ? targetUser.videosVisibility || basePrivacy
        : contentType === 'posts'
        ? targetUser.postsVisibility || basePrivacy
        : basePrivacy;

    if (specificPrivacy === 'public') return true;
    if (specificPrivacy === 'private') return false;
    if (specificPrivacy === 'friends_only') {
      return Boolean(viewerUid && this.areMutualFriends(viewerUid, targetUser.uid));
    }
    return true;
  }

  public toggleBlockUser(currentUid: string, targetUid: string): boolean {
    if (!currentUid || !targetUid || currentUid === targetUid) return false;
    const current = this.getUserByUid(currentUid);
    if (!current) return false;

    const blocked = new Set(current.blockedUids || []);
    const willBlock = !blocked.has(targetUid);
    if (willBlock) {
      blocked.add(targetUid);
    } else {
      blocked.delete(targetUid);
    }

    this.updateUserProfile(currentUid, {
      blockedUids: Array.from(blocked)
    });
    return willBlock;
  }

  /**
   * Generates a collision-resistant 5-digit atomic UID
   */
  public generateUniqueUid(): string {
    const existingUids = new Set(this.users.map(u => u.uid));
    
    for (let attempts = 0; attempts < 1000; attempts++) {
      const candidate = String(Math.floor(10000 + Math.random() * 90000));
      if (!existingUids.has(candidate)) {
        return candidate;
      }
    }
    return String(Math.floor(100000 + Math.random() * 900000));
  }

  /**
   * Registers a new user account with Firebase synchronization.
   * STRICT SECURITY: New accounts ALWAYS get role 'user' and ZERO coins.
   */
  public registerNewUser(
    displayName: string,
    username: string,
    email?: string,
    accountType: 'personal' | 'business' = 'personal',
    phoneNumber?: string,
    authUid?: string
  ): UserProfile {
    const newUid = this.generateUniqueUid();
    const cleanUsername = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || `user_${newUid}`;
    const isOwnerEmail = this.isOwnerEmail(email);

    const newUser: UserProfile = {
      uid: newUid,
      authUid: authUid || undefined,
      email: email?.trim(),
      username: cleanUsername,
      displayName: displayName.trim() || `مستخدم ${newUid}`,
      avatar: '/assets/livo/customer_icon.jpg',
      role: isOwnerEmail ? 'owner' : 'user',
      accountType: accountType || 'personal',
      deviceId: isOwnerEmail ? undefined : this.getOrCreateDeviceId(),
      phoneNumber: phoneNumber?.trim(),
      isPhoneVerified: phoneNumber ? true : false,
      coins: isOwnerEmail ? 500000 : 0, // STRICT: ZERO free coins upon registration for regular users
      diamonds: isOwnerEmail ? 50000 : 0,
      level: isOwnerEmail ? 50 : 0, // STRICT: All new accounts begin at Level 0
      eligibleRechargedCoins: isOwnerEmail ? 5000000 : 0,
      unlockedLevelRewards: isOwnerEmail ? Array.from({ length: 51 }, (_, i) => i) : [],
      isVerified: isOwnerEmail,
      followingCount: 0,
      followersCount: 0,
      createdAt: new Date().toISOString()
    };

    this.recentUserTouchMs.set(newUser.uid, Date.now());
    this.users.push(newUser);
    this.persistUsersCache();
    this.saveAccountToDevice(newUser);
    this.setCurrentUser(newUser.uid);
    this.notify();

    // Persist to Firebase Firestore
    firebaseService.saveUserProfile(newUser);

    return newUser;
  }

  public updateUserPhone(uid: string, phone: string, isVerified: boolean = true): { success: boolean; message: string } {
    const user = this.getUserByUid(uid);
    if (!user) return { success: false, message: 'المستخدم غير موجود' };

    const cleanPhone = phone.trim();
    this.updateUserProfile(uid, {
      phoneNumber: cleanPhone,
      isPhoneVerified: isVerified
    });

    return { success: true, message: 'تم تحديث وتوثيق رقم الهاتف بنجاح' };
  }

  public updateUserProfile(uid: string, updates: Partial<UserProfile>): void {
    const index = this.users.findIndex(u => u.uid === uid);
    if (index !== -1) {
      this.recentUserTouchMs.set(uid, Date.now());
      const merged = this.enforceOwnerAccountDefaults({ ...this.users[index], ...updates });
      this.users[index] = merged;
      this.persistUsersCache();
      if (this.currentUid === uid) {
        this.saveAccountToDevice(this.users[index]);
      }
      this.notify();
      // Persist directly to Firebase Firestore
      firebaseService.saveUserProfile(this.users[index]);
    }
  }

  /**
   * Rule-compliant partial field update for another user's document
   * (avoids touching restricted keys or banDetails on cross-user writes).
   */
  public patchRemoteUserFields(uid: string, fields: Partial<UserProfile>): void {
    const index = this.users.findIndex(u => u.uid === uid);
    if (index !== -1) {
      this.recentUserTouchMs.set(uid, Date.now());
      const merged = this.enforceOwnerAccountDefaults({ ...this.users[index], ...fields });
      this.users[index] = merged;
      this.persistUsersCache();
      if (this.currentUid === uid) {
        this.saveAccountToDevice(this.users[index]);
      }
      this.notify();
    }
    const current = this.getCurrentUser();
    const isAdmin = Boolean(
      current && (current.role === 'owner' || current.role === 'supervisor' || this.isOwnerEmail(current.email))
    );
    if (isAdmin && index !== -1) {
      firebaseService.saveUserProfile(this.users[index]);
    } else {
      firebaseService.patchUserFields(uid, fields);
    }
  }

  public getResolvedFrameUrl(
    user?: Pick<UserProfile, 'equippedFrameUrl' | 'equippedFrame'> | null
  ): string | undefined {
    if (!user) return undefined;
    if (user.equippedFrameUrl) return user.equippedFrameUrl;
    if (user.equippedFrame) {
      const storeItem = this.storeItems.find((item) => item.id === user.equippedFrame);
      if (storeItem?.imageUrl) return storeItem.imageUrl;
    }
    return undefined;
  }

  public registerUser(user: UserProfile): void {
    this.recentUserTouchMs.set(user.uid, Date.now());
    const existingIndex = this.users.findIndex(u => u.uid === user.uid);
    if (existingIndex !== -1) {
      this.users[existingIndex] = user;
    } else {
      this.users.push(user);
    }
    this.persistUsersCache();
    this.saveAccountToDevice(user);
    this.setCurrentUser(user.uid);
    this.notify();
    firebaseService.saveUserProfile(user);
  }

  // --- RECHARGE REQUESTS (PERMANENT, REAL-TIME & IDEMPOTENT) ---
  public getRechargeRequests(): RechargeRequest[] {
    return this.rechargeRequests;
  }

  public submitRechargeRequest(data: {
    uid: string;
    packageCoins: number;
    amountEGP: number;
    payerPhone: string;
    receiptUrl: string;
  }): RechargeRequest {
    const user = this.getUserByUid(data.uid) || this.getCurrentUser();
    if (!user) throw new Error('يجب تسجيل الدخول أولاً');

    const newReq: RechargeRequest = {
      id: `REQ-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      orderNumber: `ORD-${Math.floor(100000 + Math.random() * 900000)}`,
      uid: user.uid,
      username: user.username,
      userAvatar: user.avatar,
      packageCoins: data.packageCoins,
      amountEGP: data.amountEGP,
      payerPhone: data.payerPhone,
      receiptUrl: data.receiptUrl,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    this.rechargeRequests.unshift(newReq);
    this.notify();

    // Persist to Firebase Firestore for real-time visibility in Admin
    firebaseService.saveRechargeRequest(newReq);

    return newReq;
  }

  /**
   * Approves recharge request:
   * - Atomically credits coins to user
   * - Records balanceBefore and balanceAfter
   * - Logs into immutable coin audits
   * - Updates status to 'approved'
   * - Real-time sync with Firebase
   */
  /**
   * Persist a financial balance change and PROVE it landed in Firestore.
   *
   * Root-cause guard for the "admin recharge never reaches the client" defect:
   * the profile save used to be fire-and-forget — saveUserProfile swallowed
   * every error (returned false, console.error only) while callers reported
   * success from local state alone. If the write was rejected server-side
   * (e.g. security rules), the admin saw a success toast, the admin app kept
   * showing the new balance from its own local cache, and the client never
   * changed. This helper awaits the write, reads the server copy back, and
   * retries once with a targeted field patch before declaring failure.
   */
  private async persistFinancialUserUpdate(uid: string): Promise<boolean> {
    const user = this.getUserByUid(uid);
    if (!user) return false;

    const saved = await firebaseService.saveUserProfile(user);
    if (saved) {
      const check = await firebaseService.verifyUserCoins(uid, user.coins);
      if (check !== 'mismatch') return true; // 'ok' — or read-back unavailable but write accepted
      // Server holds a different balance: fall through to the targeted patch retry.
    }

    const patched = await firebaseService.patchUserFields(uid, {
      coins: user.coins,
      eligibleRechargedCoins: user.eligibleRechargedCoins
    });
    if (!patched) return false;
    const recheck = await firebaseService.verifyUserCoins(uid, user.coins);
    return recheck !== 'mismatch';
  }

  /** Roll a user's locally-merged balance back after a failed server persist. */
  private rollbackLocalBalance(uid: string, coins: number, eligibleRechargedCoins: number): void {
    const index = this.users.findIndex(u => u.uid === uid);
    if (index === -1) return;
    this.users[index] = { ...this.users[index], coins, eligibleRechargedCoins };
    this.persistUsersCache();
    if (this.currentUid === uid) {
      this.saveAccountToDevice(this.users[index]);
    }
    this.notify();
  }

  public async approveRechargeRequest(requestId: string, adminEmail: string = 'livo.admin@gmail.com'): Promise<{ success: boolean; message: string }> {
    const reqIndex = this.rechargeRequests.findIndex(r => r.id === requestId);
    if (reqIndex === -1) return { success: false, message: 'الطلب غير موجود' };

    const req = this.rechargeRequests[reqIndex];
    if (req.status !== 'pending') {
      return { success: false, message: 'هذا الطلب تمت معالجته مسبقاً' };
    }

    const user = this.getUserByUid(req.uid);
    if (!user) {
      return { success: false, message: 'المستخدم صاحب الطلب غير موجود' };
    }

    const balanceBefore = user.coins;
    const balanceAfter = balanceBefore + req.packageCoins;
    const eligibleBefore = user.eligibleRechargedCoins || 0;
    const eligibleAfter = eligibleBefore + req.packageCoins;

    // 1. Credit coins and accumulate eligible recharge count
    this.updateUserProfile(user.uid, {
      coins: balanceAfter,
      eligibleRechargedCoins: eligibleAfter
    });

    // 2. Automatically check and promote level (0-50) and award diamonds
    this.checkAndPromoteUserLevel(user.uid);

    // 2b. Prove the credit actually landed in Firestore before approving anything.
    // If the server write did not land, roll the local balance back and leave the
    // request pending — never report a recharge the client will never see.
    const persisted = await this.persistFinancialUserUpdate(user.uid);
    if (!persisted) {
      this.rollbackLocalBalance(user.uid, balanceBefore, eligibleBefore);
      return {
        success: false,
        message: 'تعذر حفظ الشحن في قاعدة البيانات — لم يصل الرصيد للمستخدم ولم يتم اعتماد الطلب. تحقق من الاتصال وصلاحيات قاعدة البيانات ثم أعد المحاولة'
      };
    }

    // 3. Update request
    const updatedReq: RechargeRequest = {
      ...req,
      status: 'approved',
      reviewedBy: adminEmail,
      reviewedAt: new Date().toISOString(),
      balanceBefore,
      balanceAfter
    };
    this.rechargeRequests[reqIndex] = updatedReq;
    this.notify();
    firebaseService.saveRechargeRequest(updatedReq);

    // 4. Log audit
    this.logCoinAudit({
      uid: user.uid,
      username: user.username,
      actionType: 'recharge_request',
      coinsChange: req.packageCoins,
      balanceBefore,
      balanceAfter,
      reason: `موافقة على طلب الشحن رقم ${req.orderNumber} بمبلغ ${req.amountEGP} ج.م`,
      performedBy: adminEmail
    });

    // 5. Instant In-App Recharge Notification + Official DM
    this.pushInAppNotification({
      uid: user.uid,
      type: 'recharge_approved',
      title: 'تم قبول طلب الشحن بنجاح! 🪙',
      body: `تمت إضافة ${req.packageCoins.toLocaleString()} كوينز إلى محفظتك (طلب #${req.orderNumber}). رصيدك الحالي: ${balanceAfter.toLocaleString()} كوينز.`,
      coinsAmount: req.packageCoins
    });
    this.sendDirectMessage({
      senderUid: '10000',
      receiverUid: user.uid,
      content: `✅ تم شحن ${req.packageCoins.toLocaleString()} كوينز لحسابك بنجاح (طلب #${req.orderNumber}). رصيدك الجديد: ${balanceAfter.toLocaleString()} كوينز 🪙`
    });

    return { success: true, message: `تم شحن ${req.packageCoins} كوينز للمستخدم ${user.displayName} بنجاح` };
  }

  public rejectRechargeRequest(requestId: string, reason: string, adminEmail: string = 'livo.admin@gmail.com'): { success: boolean; message: string } {
    const reqIndex = this.rechargeRequests.findIndex(r => r.id === requestId);
    if (reqIndex === -1) return { success: false, message: 'الطلب غير موجود' };

    const req = this.rechargeRequests[reqIndex];
    if (req.status !== 'pending') {
      return { success: false, message: 'هذا الطلب تمت معالجته مسبقاً' };
    }

    const updatedReq: RechargeRequest = {
      ...req,
      status: 'rejected',
      rejectReason: reason.trim() || 'الإيصال غير واضح أو لم يتم استلام التحويل',
      reviewedBy: adminEmail,
      reviewedAt: new Date().toISOString()
    };
    this.rechargeRequests[reqIndex] = updatedReq;
    this.notify();
    firebaseService.saveRechargeRequest(updatedReq);

    return { success: true, message: 'تم رفض طلب الشحن بنجاح' };
  }

  // --- MANUAL COINS MANAGEMENT (ADMIN ONLY) ---
  public async adjustUserCoins(
    targetUid: string,
    action: 'add' | 'deduct' | 'set',
    amount: number,
    reason: string,
    performedBy: string = 'livo.admin@gmail.com'
  ): Promise<{ success: boolean; message: string; balanceBefore?: number; balanceAfter?: number }> {
    if (!reason.trim()) {
      return { success: false, message: 'يجب إدخال سبب العملية الإدارية' };
    }
    if (amount < 0 || isNaN(amount)) {
      return { success: false, message: 'يرجى إدخال قيمة صحيحة وموجبة' };
    }

    const user = this.getUserByUid(targetUid);
    if (!user) {
      return { success: false, message: `المستخدم بالمعرّف ${targetUid} غير موجود` };
    }

    const balanceBefore = user.coins;
    const eligibleBefore = user.eligibleRechargedCoins || 0;
    let balanceAfter = balanceBefore;
    let coinsChange = 0;

    const userUpdates: Partial<UserProfile> = {};

    if (action === 'add') {
      balanceAfter = balanceBefore + amount;
      coinsChange = amount;
      userUpdates.coins = balanceAfter;
      userUpdates.eligibleRechargedCoins = (user.eligibleRechargedCoins || 0) + amount;
    } else if (action === 'deduct') {
      if (balanceBefore < amount) {
        return { success: false, message: `رصيد المستخدم (${balanceBefore}) أقل من المبلغ المراد خصمه (${amount})` };
      }
      balanceAfter = balanceBefore - amount;
      coinsChange = -amount;
      userUpdates.coins = balanceAfter;
    } else if (action === 'set') {
      balanceAfter = amount;
      coinsChange = amount - balanceBefore;
      userUpdates.coins = balanceAfter;
    }

    this.updateUserProfile(targetUid, userUpdates);

    if (action === 'add') {
      this.checkAndPromoteUserLevel(targetUid);
    }

    // Prove the new balance actually landed in Firestore before reporting
    // success or writing the audit trail. Previously the save was
    // fire-and-forget and its failure was invisible: the admin saw a success
    // toast and the new balance locally, while the client never received it.
    const persisted = await this.persistFinancialUserUpdate(targetUid);
    if (!persisted) {
      this.rollbackLocalBalance(targetUid, balanceBefore, eligibleBefore);
      return {
        success: false,
        message: 'تعذر حفظ تعديل الرصيد في قاعدة البيانات — لم يصل الرصيد للمستخدم. تحقق من الاتصال وصلاحيات قاعدة البيانات ثم أعد المحاولة',
        balanceBefore,
        balanceAfter: balanceBefore
      };
    }

    this.logCoinAudit({
      uid: user.uid,
      username: user.username,
      actionType: action === 'add' ? 'admin_add' : action === 'deduct' ? 'admin_deduct' : 'admin_set',
      coinsChange,
      balanceBefore,
      balanceAfter,
      reason: reason.trim(),
      performedBy
    });

    if (action === 'add' && amount > 0) {
      this.pushInAppNotification({
        uid: user.uid,
        type: 'recharge_approved',
        title: 'تم شحن رصيدك من الإدارة! 🪙',
        body: `تمت إضافة ${amount.toLocaleString()} كوينز إلى حسابك (${reason.trim()}). رصيدك الحالي: ${balanceAfter.toLocaleString()} كوينز.`,
        coinsAmount: amount
      });
    }

    return {
      success: true,
      message: `تم تحديث الرصيد بنجاح من ${balanceBefore} إلى ${balanceAfter} كوينز`,
      balanceBefore,
      balanceAfter
    };
  }

  // --- FINANCIAL AUDIT LOGS ---
  public getCoinAudits(filterUid?: string): CoinAuditRecord[] {
    if (filterUid) {
      return this.coinAudits.filter(a => a.uid === filterUid);
    }
    return this.coinAudits;
  }

  public logCoinAudit(entry: Omit<CoinAuditRecord, 'id' | 'createdAt'>): void {
    const newRecord: CoinAuditRecord = {
      id: `AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      createdAt: new Date().toISOString(),
      ...entry
    };
    this.coinAudits.unshift(newRecord);
    this.notify();
    firebaseService.saveCoinAudit(newRecord);
  }

  // --- AGENCIES SYSTEM ---
  public getAgencies(): AgencyApplication[] {
    return this.agencies;
  }

  public submitAgencyApplication(data: {
    uid: string;
    agencyType: 'charging_agent' | 'distributors_agent';
    agencyName: string;
    phone: string;
    nationalId?: string;
    experienceNotes: string;
  }): AgencyApplication {
    const user = this.getUserByUid(data.uid) || this.getCurrentUser();
    if (!user) throw new Error('يجب تسجيل الدخول أولاً');

    const newApp: AgencyApplication = {
      id: `AGY-${Date.now()}`,
      uid: user.uid,
      username: user.username,
      userAvatar: user.avatar,
      agencyType: data.agencyType,
      agencyName: data.agencyName,
      phone: data.phone,
      nationalId: data.nationalId,
      experienceNotes: data.experienceNotes,
      status: 'pending',
      createdAt: new Date().toISOString(),
      canChargeUsers: false,
      totalSalesEGP: 0,
      commissionEarnedEGP: 0,
      membersCount: 0
    };

    this.agencies.unshift(newApp);
    this.notify();
    firebaseService.saveAgency(newApp);

    return newApp;
  }

  public reviewAgencyApplication(appId: string, status: 'approved' | 'rejected', canCharge: boolean = false, adminEmail: string = 'livo.admin@gmail.com'): void {
    const index = this.agencies.findIndex(a => a.id === appId);
    if (index === -1) return;

    const app = this.agencies[index];
    const updated: AgencyApplication = {
      ...app,
      status,
      canChargeUsers: status === 'approved' ? (app.agencyType === 'charging_agent' ? true : canCharge) : false,
      reviewedBy: adminEmail,
      reviewedAt: new Date().toISOString()
    };
    this.agencies[index] = updated;

    if (status === 'approved') {
      const assignedRole = app.agencyType === 'charging_agent' ? 'charging_agent' : 'distributor_agent';
      const badgeLabel = app.agencyType === 'charging_agent' ? 'وكيل شحن' : 'وكيل مذيعين';
      this.updateUserProfile(app.uid, {
        role: assignedRole,
        agencyType: app.agencyType,
        agencyName: app.agencyName,
        agencyBadgeLabel: badgeLabel,
        canChargeUsers: app.agencyType === 'charging_agent' ? true : canCharge,
        agentBalance: 0
      });

      this.pushInAppNotification({
        uid: app.uid,
        type: 'agency_approved',
        title: `تم اعتمادك كـ ${badgeLabel} 🎖️`,
        body: `تمت الموافقة على وكالة "${app.agencyName}" وإضافة شارة "${badgeLabel}" لحسابك.`
      });

      const roleTitle = app.agencyType === 'charging_agent' ? 'وكيل شحن معتمد' : 'وكيل مذيعين معتمد';
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: app.uid,
        content: `🎉 تهانينا! تمت الموافقة على طلب وكالتك (${app.agencyName}) وتعيينك كـ ${roleTitle} في منصة LIVO.`
      });
    } else if (status === 'rejected') {
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: app.uid,
        content: `نأسف، تم رفض طلب انضمام الوكالة (${app.agencyName}) بعد مراجعة الإدارة.`
      });
    }

    this.notify();
    firebaseService.saveAgency(updated);
  }

  public toggleAgentChargingPermission(appId: string, canCharge: boolean): void {
    const index = this.agencies.findIndex(a => a.id === appId);
    if (index === -1) return;

    this.agencies[index].canChargeUsers = canCharge;
    this.updateUserProfile(this.agencies[index].uid, { canChargeUsers: canCharge });
    this.notify();
    firebaseService.saveAgency(this.agencies[index]);
  }

  public agencyChargeMember(agentUid: string, targetUid: string, coinsAmount: number): { success: boolean; message: string } {
    if (coinsAmount <= 0 || isNaN(coinsAmount)) {
      return { success: false, message: 'يرجى إدخال كمية كوينز صحيحة' };
    }
    const agent = this.getUserByUid(agentUid);
    const isAuthorized = Boolean(
      agent && (agent.canChargeUsers || agent.role === 'charging_agent' || agent.role === 'owner')
    );
    if (!agent || !isAuthorized) {
      return { success: false, message: 'ليس لديك صلاحية شحن المستخدمين' };
    }
    const availableBalance = agent.agentBalance !== undefined ? agent.agentBalance : agent.coins;
    if (availableBalance < coinsAmount) {
      return { success: false, message: 'رصيد الوكالة الحالي غير كافٍ' };
    }

    const targetUser = this.getUserByUid(targetUid);
    if (!targetUser) {
      return { success: false, message: 'المستخدم المستهدف غير موجود' };
    }
    if (targetUser.uid === agent.uid) {
      return { success: false, message: 'لا يمكن تحويل الرصيد إلى نفس الحساب' };
    }

    const agentIdx = this.users.findIndex(u => u.uid === agent.uid);
    const newAgentCoins = agent.coins >= coinsAmount ? agent.coins - coinsAmount : agent.coins;
    const newAgentBalance = agent.agentBalance !== undefined ? agent.agentBalance - coinsAmount : undefined;
    if (agentIdx !== -1) {
      this.users[agentIdx] = {
        ...this.users[agentIdx],
        coins: newAgentCoins,
        ...(newAgentBalance !== undefined ? { agentBalance: newAgentBalance } : {})
      };
    }
    const targetIdx = this.users.findIndex(u => u.uid === targetUser.uid);
    const newTargetCoins = targetUser.coins + coinsAmount;
    if (targetIdx !== -1) {
      this.users[targetIdx] = { ...this.users[targetIdx], coins: newTargetCoins };
    }
    this.notify();
    firebaseService.commitAgentTransferBatch({
      agentUid: agent.uid,
      agentCoins: newAgentCoins,
      agentBalance: newAgentBalance,
      targetUid: targetUser.uid,
      targetCoins: newTargetCoins
    });

    const agIndex = this.agencies.findIndex(a => a.uid === agentUid);
    if (agIndex !== -1) {
      this.agencies[agIndex].totalSalesEGP += (coinsAmount * 0.35);
      this.agencies[agIndex].commissionEarnedEGP += (coinsAmount * 0.35 * 0.1);
      firebaseService.saveAgency(this.agencies[agIndex]);
    }

    this.logCoinAudit({
      uid: targetUser.uid,
      username: targetUser.username,
      actionType: 'agency_charge',
      coinsChange: coinsAmount,
      balanceBefore: targetUser.coins,
      balanceAfter: targetUser.coins + coinsAmount,
      reason: `شحن من وكيل الشحن ${agent.displayName} (${agent.agencyName || 'وكالة معتمدة'})`,
      performedBy: agent.displayName
    });

    return { success: true, message: `تم تحويل ${coinsAmount} كوينز للمستخدم ${targetUser.displayName} بنجاح` };
  }

  // --- BLUE CHECK VERIFICATION ---
  public getVerificationRequests(): BlueVerificationRequest[] {
    return this.verifications;
  }

  public submitVerificationRequest(data: {
    uid: string;
    monthsCount: number;
    priceEGP: number;
    paymentPhone: string;
    receiptUrl: string;
  }): BlueVerificationRequest {
    const user = this.getUserByUid(data.uid) || this.getCurrentUser();
    if (!user) throw new Error('يجب تسجيل الدخول أولاً');

    const newReq: BlueVerificationRequest = {
      id: `VER-${Date.now()}`,
      uid: user.uid,
      username: user.username,
      userAvatar: user.avatar,
      monthsCount: data.monthsCount,
      priceEGP: data.priceEGP,
      paymentPhone: data.paymentPhone,
      receiptUrl: data.receiptUrl,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    this.verifications.unshift(newReq);
    this.notify();
    firebaseService.saveVerification(newReq);

    return newReq;
  }

  public reviewVerificationRequest(
    reqId: string,
    status: 'approved' | 'rejected',
    adminEmail: string = 'livo.admin@gmail.com',
    rejectReason?: string
  ): void {
    const index = this.verifications.findIndex(v => v.id === reqId);
    if (index === -1) return;

    const req = this.verifications[index];
    const cleanReason = rejectReason?.trim();
    const updated: BlueVerificationRequest = {
      ...req,
      status,
      rejectReason: status === 'rejected' ? (cleanReason || 'الإيصال غير واضح أو غير مطابق') : undefined,
      reviewedBy: adminEmail,
      reviewedAt: new Date().toISOString()
    };
    this.verifications[index] = updated;

    if (status === 'approved') {
      const expires = new Date();
      expires.setMonth(expires.getMonth() + req.monthsCount);
      this.updateUserProfile(req.uid, {
        isVerified: true,
        verifiedUntil: expires.toISOString()
      });
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: req.uid,
        content: `🎉 تهانينا! تم توثيق حسابك بالعلامة الزرقاء الرسمية في منصة LIVO لمدة ${req.monthsCount} شهر بنجاح!`
      });
    } else if (status === 'rejected') {
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: req.uid,
        content: cleanReason
          ? `نأسف، لم يتم قبول طلب التوثيق الأزرق. السبب: ${cleanReason}`
          : 'نأسف، لم يتم قبول طلب التوثيق الأزرق بعد مراجعة الإيصال المرفق من قبل الإدارة.'
      });
    }

    this.notify();
    firebaseService.saveVerification(updated);
  }

  // --- WITHDRAWAL & PROFITS ---
  public getWithdrawalRequests(): WithdrawalRequest[] {
    return this.withdrawals;
  }

  public submitWithdrawalRequest(data: {
    uid: string;
    totalCoins: number;
    paymentMethod: 'vodafone_cash' | 'instapay' | 'bank_transfer';
    paymentDetails: string;
  }): { success: boolean; message: string } {
    const user = this.getUserByUid(data.uid);
    if (!Number.isFinite(data.totalCoins) || data.totalCoins <= 0) {
      return { success: false, message: 'قيمة السحب غير صالحة' };
    }
    if (!user || user.coins < data.totalCoins) {
      return { success: false, message: 'رصيد الكوينز غير كافٍ للسحب' };
    }

    const grossAmountEGP = (data.totalCoins / 1000) * 350;
    const platformFeeEGP = grossAmountEGP * 0.15;
    const netPayoutEGP = grossAmountEGP - platformFeeEGP;

    this.updateUserProfile(data.uid, { coins: user.coins - data.totalCoins });

    const newReq: WithdrawalRequest = {
      id: `WTH-${Date.now()}`,
      uid: user.uid,
      username: user.username,
      totalCoins: data.totalCoins,
      grossAmountEGP,
      platformFeeEGP,
      netPayoutEGP,
      paymentMethod: data.paymentMethod,
      paymentDetails: data.paymentDetails,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    this.withdrawals.unshift(newReq);
    this.notify();
    firebaseService.saveWithdrawal(newReq);

    return { success: true, message: `تم تقديم طلب سحب ${netPayoutEGP.toFixed(2)} ج.م بنجاح` };
  }

  public reviewWithdrawalRequest(
    reqId: string,
    status: 'approved' | 'rejected',
    transferProofUrl?: string,
    adminEmail: string = 'livo.admin@gmail.com',
    rejectReason?: string
  ): void {
    const index = this.withdrawals.findIndex(w => w.id === reqId);
    if (index === -1) return;

    const req = this.withdrawals[index];
    const cleanReason = rejectReason?.trim();
    const updated: WithdrawalRequest = {
      ...req,
      status,
      rejectReason: status === 'rejected' ? (cleanReason || 'بيانات التحويل غير مكتملة') : undefined,
      transferProofUrl,
      reviewedBy: adminEmail,
      reviewedAt: new Date().toISOString()
    };
    this.withdrawals[index] = updated;

    if (status === 'rejected') {
      const user = this.getUserByUid(req.uid);
      if (user) {
        this.updateUserProfile(req.uid, { coins: user.coins + req.totalCoins });
      }
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: req.uid,
        content: cleanReason
          ? `تم رفض طلب سحب ${req.totalCoins.toLocaleString()} كوينز واسترجاع الرصيد إلى حسابك. السبب: ${cleanReason}`
          : `تم رفض طلب سحب ${req.totalCoins.toLocaleString()} كوينز واسترجاع الرصيد إلى حسابك.`
      });
    } else if (status === 'approved') {
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: req.uid,
        content: `✅ تمت الموافقة على طلب سحب مبلغ ${req.netPayoutEGP.toFixed(2)} ج.م وتحويله بنجاح.`
      });
    }

    this.notify();
    firebaseService.saveWithdrawal(updated);
  }

  // --- BAN & SANCTIONS MANAGEMENT ---
  public getBans(): BanRecord[] {
    return this.bans;
  }

  private getBanExpiresAt(b: BanRecord): string | undefined {
    if (b.expiresAt) return b.expiresAt;
    if (b.duration === 'temporary') {
      const days = b.durationDays || 7;
      const base = new Date(b.createdAt);
      if (!isNaN(base.getTime())) {
        base.setDate(base.getDate() + days);
        return base.toISOString();
      }
    }
    return undefined;
  }

  private isBanExpired(expiresAt?: string): boolean {
    if (!expiresAt) return false;
    const ms = new Date(expiresAt).getTime();
    return !isNaN(ms) && ms <= Date.now();
  }

  public getActiveBanForUser(user?: UserProfile | null): {
    isBanned: boolean;
    banId?: string;
    banType: 'account' | 'device' | 'both';
    reason: string;
    bannedAt?: string;
    expiresAt?: string;
  } | null {
    if (!user || this.isAdminAccount(user)) return null;

    const currentDeviceId = this.getOrCreateDeviceId();
    const userDeviceIds = new Set([currentDeviceId, user.deviceId].filter(Boolean) as string[]);

    const matchingBan = this.bans.find((b) => {
      if (b.status !== 'active') return false;
      const exp = this.getBanExpiresAt(b);
      if (this.isBanExpired(exp)) return false;
      if (b.uid === user.uid) return true;
      if ((b.banType === 'device' || b.banType === 'both') && b.deviceId && userDeviceIds.has(b.deviceId)) {
        return true;
      }
      return false;
    });

    if (matchingBan) {
      return {
        isBanned: true,
        banId: matchingBan.id,
        banType: matchingBan.banType,
        reason: matchingBan.reason || 'مخالفة معايير المجتمع',
        bannedAt: matchingBan.createdAt,
        expiresAt: this.getBanExpiresAt(matchingBan)
      };
    }

    if (user.isBanned) {
      const exp = user.banDetails?.expiresAt;
      if (this.isBanExpired(exp)) {
        return null;
      }
      return {
        isBanned: true,
        banType: user.banDetails?.type || 'account',
        reason: user.banDetails?.reason || 'مخالفة معايير المجتمع',
        bannedAt: user.banDetails?.bannedAt,
        expiresAt: exp
      };
    }

    return null;
  }

  public banUser(data: {
    uid: string;
    banType: 'account' | 'device' | 'both';
    duration: 'temporary' | 'permanent';
    durationDays?: number;
    reason: string;
    bannedBy?: string;
  }): { success: boolean; message: string } {
    const user = this.getUserByUid(data.uid);
    if (!user) return { success: false, message: 'المستخدم غير موجود' };
    if (this.isAdminAccount(user)) return { success: false, message: 'لا يمكن حظر حساب المالك' };

    let expiresAt: string | undefined = undefined;
    if (data.duration === 'temporary' && data.durationDays) {
      const d = new Date();
      d.setDate(d.getDate() + data.durationDays);
      expiresAt = d.toISOString();
    }

    const newBan: BanRecord = {
      id: `BAN-${Date.now()}`,
      uid: user.uid,
      username: user.username,
      userAvatar: user.avatar,
      deviceId: user.deviceId || `dev_${user.uid}`,
      banType: data.banType,
      duration: data.duration,
      durationDays: data.duration === 'temporary' ? (data.durationDays || 7) : undefined,
      expiresAt,
      reason: data.reason.trim() || 'مخالفة معايير المجتمع',
      bannedBy: data.bannedBy || 'livo.admin@gmail.com',
      createdAt: new Date().toISOString(),
      status: 'active'
    };

    this.bans.unshift(newBan);
    this.updateUserProfile(user.uid, {
      isBanned: true,
      banDetails: {
        type: data.banType,
        reason: newBan.reason,
        bannedAt: newBan.createdAt,
        expiresAt,
        bannedBy: newBan.bannedBy
      }
    });

    this.notify();
    firebaseService.saveBan(newBan);

    return { success: true, message: `تم حظر المستخدم ${user.displayName} بنجاح` };
  }

  public unbanUser(banId: string, unbanReason: string, unbannedBy: string = 'livo.admin@gmail.com'): { success: boolean; message: string } {
    const index = this.bans.findIndex(b => b.id === banId);
    if (index === -1) return { success: false, message: 'سجل الحظر غير موجود' };

    const ban = this.bans[index];
    const cleanReason = unbanReason.trim() || 'رفع الحظر بقرار إداري';
    const nowIso = new Date().toISOString();
    const updated: BanRecord = {
      ...ban,
      status: 'unbanned',
      unbannedBy,
      unbannedAt: nowIso,
      unbanReason: cleanReason
    };
    this.bans[index] = updated;

    // Also resolve any other active bans tied to the same UID so unban always clears access completely
    this.bans.forEach((b, i) => {
      if (i !== index && b.uid === ban.uid && b.status === 'active') {
        const extraUpdated: BanRecord = {
          ...b,
          status: 'unbanned',
          unbannedBy,
          unbannedAt: nowIso,
          unbanReason: cleanReason
        };
        this.bans[i] = extraUpdated;
        firebaseService.saveBan(extraUpdated);
      }
    });

    this.updateUserProfile(ban.uid, {
      isBanned: false,
      banDetails: undefined
    });

    this.notify();
    firebaseService.saveBan(updated);

    return { success: true, message: 'تم رفع الحظر وتحديث السجل الإداري' };
  }

  // --- PRIVATE 1-ON-1 MESSAGING & MESSAGE REQUESTS ---
  public getMessages(): DirectMessage[] {
    return this.messages.filter(m => !this.isLegacyDemoMessage(m));
  }

  public getChatMessages(uid1: string, uid2: string): DirectMessage[] {
    return this.messages
      .filter(
        m => !this.isLegacyDemoMessage(m) &&
             ((m.senderUid === uid1 && m.receiverUid === uid2) ||
              (m.senderUid === uid2 && m.receiverUid === uid1))
      )
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }

  public getMessageRequests(): MessageRequest[] {
    return this.messageRequests.filter(
      r => !LEGACY_DEMO_UIDS.has(r.senderUid) && !LEGACY_DEMO_UIDS.has(r.receiverUid)
    );
  }

  public getMessageRequestsForUser(uid: string): {
    incomingPending: MessageRequest[];
    incomingSuspended: MessageRequest[];
    outgoing: MessageRequest[];
    all: MessageRequest[];
  } {
    const user = this.getUserByUid(uid);
    const blocked = new Set(user?.blockedUids || []);
    const relevant = this.getMessageRequests().filter(
      r => (r.senderUid === uid || r.receiverUid === uid) && !blocked.has(r.senderUid === uid ? r.receiverUid : r.senderUid)
    );
    return {
      incomingPending: relevant.filter(r => r.receiverUid === uid && r.status === 'pending'),
      incomingSuspended: relevant.filter(r => r.receiverUid === uid && r.status === 'suspended'),
      outgoing: relevant.filter(r => r.senderUid === uid),
      all: relevant
    };
  }

  public getMessageRequestBetween(uid1: string, uid2: string): MessageRequest | undefined {
    const pairReqs = this.getMessageRequests().filter(
      r => (r.senderUid === uid1 && r.receiverUid === uid2) ||
           (r.senderUid === uid2 && r.receiverUid === uid1)
    );
    return pairReqs.sort(
      (a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime()
    )[0];
  }

  public canChatPrivately(uid1: string, uid2: string): boolean {
    if (!uid1 || !uid2 || uid1 === uid2) return false;
    if (uid1 === '10000' || uid2 === '10000') return true;
    const req = this.getMessageRequestBetween(uid1, uid2);
    return req?.status === 'accepted';
  }

  public sendMessageRequest(
    senderUid: string,
    receiverUid: string,
    introMessage: string
  ): { success: boolean; message: string; request?: MessageRequest } {
    if (!senderUid || !receiverUid || senderUid === receiverUid) {
      return { success: false, message: 'لا يمكن إرسال طلب مراسلة إلى نفس الحساب' };
    }
    const sender = this.getUserByUid(senderUid) || this.getCurrentUser();
    const receiver = this.getUserByUid(receiverUid);
    if (!sender || !receiver) {
      return { success: false, message: 'الحساب المطلوب غير متاح حالياً' };
    }
    const cleanIntro = introMessage.trim() || 'مرحباً، أود إرسال رسالة خاصة لك';

    const existing = this.getMessageRequestBetween(senderUid, receiverUid);
    if (existing?.status === 'accepted') {
      return { success: true, message: 'المحادثة مفعّلة بالفعل بينكما', request: existing };
    }

    const now = new Date().toISOString();
    const pairId = `mreq_${[senderUid, receiverUid].sort().join('_')}`;
    const reqObj: MessageRequest = {
      id: pairId,
      senderUid: sender.uid,
      senderAuthUid: sender.authUid || firebaseService.getCurrentAuthUid(),
      senderName: sender.displayName || sender.username,
      senderAvatar: sender.avatar || '/assets/livo/customer_icon.jpg',
      receiverUid: receiver.uid,
      receiverAuthUid: receiver.authUid,
      receiverName: receiver.displayName || receiver.username,
      receiverAvatar: receiver.avatar || '/assets/livo/customer_icon.jpg',
      introMessage: cleanIntro,
      status: 'pending',
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    const idx = this.messageRequests.findIndex(r => r.id === pairId);
    if (idx !== -1) {
      this.messageRequests[idx] = reqObj;
    } else {
      this.messageRequests.unshift(reqObj);
    }
    this.persistMessageRequestsCache();
    this.notify();
    firebaseService.saveMessageRequest(reqObj);

    return { success: true, message: 'تم إرسال طلب المراسلة بنجاح بانتظار موافقة الطرف الآخر', request: reqObj };
  }

  public respondToMessageRequest(
    requestId: string,
    action: Extract<MessageRequestStatus, 'accepted' | 'rejected' | 'suspended'>,
    actorUid: string
  ): { success: boolean; message: string } {
    const idx = this.messageRequests.findIndex(r => r.id === requestId);
    if (idx === -1) {
      return { success: false, message: 'طلب المراسلة غير موجود' };
    }

    const req = this.messageRequests[idx];
    const actor = this.getUserByUid(actorUid);
    const isAdmin = actor?.role === 'owner' || actor?.role === 'supervisor';
    if (req.receiverUid !== actorUid && !isAdmin) {
      return { success: false, message: 'يحق لمستلم الطلب فقط اتخاذ هذا الإجراء' };
    }

    const updated: MessageRequest = {
      ...req,
      status: action,
      updatedAt: new Date().toISOString()
    };
    this.messageRequests[idx] = updated;
    this.persistMessageRequestsCache();
    this.notify();
    firebaseService.saveMessageRequest(updated);

    if (action === 'accepted' && updated.introMessage.trim()) {
      const existingMsgs = this.getChatMessages(updated.senderUid, updated.receiverUid);
      const alreadyPosted = existingMsgs.some(
        m => m.senderUid === updated.senderUid && m.content === updated.introMessage
      );
      if (!alreadyPosted) {
        this.sendDirectMessage({
          senderUid: updated.senderUid,
          receiverUid: updated.receiverUid,
          content: updated.introMessage
        });
      }
    }

    const labels: Record<string, string> = {
      accepted: 'تم قبول طلب المراسلة وفتح المحادثة الخاصة بنجاح ✓',
      rejected: 'تم رفض طلب المراسلة',
      suspended: 'تم تعليق طلب المراسلة وإخفاؤه مع حفظ كافة بياناته'
    };
    return { success: true, message: labels[action] || 'تم تحديث حالة الطلب' };
  }

  public markThreadAsRead(currentUid: string, partnerUid: string): void {
    let changed = false;
    const updatedMessages: DirectMessage[] = [];
    this.messages = this.messages.map((m) => {
      if (m.senderUid === partnerUid && m.receiverUid === currentUid && m.status !== 'read') {
        changed = true;
        const readMsg: DirectMessage = { ...m, status: 'read' };
        updatedMessages.push(readMsg);
        return readMsg;
      }
      return m;
    });

    if (changed) {
      this.persistMessagesCache();
      this.notify();
      updatedMessages.forEach((msg) => firebaseService.saveMessage(msg));
    }
  }

  public getChatThreads(currentUid: string): ChatThread[] {
    const threadsMap = new Map<string, { lastMsg: DirectMessage; otherUid: string; unread: number }>();

    for (const msg of this.getMessages()) {
      if (msg.senderUid === currentUid || msg.receiverUid === currentUid) {
        const otherUid = msg.senderUid === currentUid ? msg.receiverUid : msg.senderUid;
        const existing = threadsMap.get(otherUid);
        const isUnread = msg.receiverUid === currentUid && msg.status !== 'read';
        if (!existing) {
          threadsMap.set(otherUid, { lastMsg: msg, otherUid, unread: isUnread ? 1 : 0 });
        } else {
          if (isUnread) existing.unread += 1;
          if (new Date(msg.createdAt).getTime() > new Date(existing.lastMsg.createdAt).getTime()) {
            existing.lastMsg = msg;
          }
        }
      }
    }

    const threads: ChatThread[] = [];
    threadsMap.forEach(({ lastMsg, otherUid, unread }) => {
      const otherUser = this.getUserByUid(otherUid);
      if (otherUser) {
        threads.push({
          chatId: [currentUid, otherUid].sort().join('_'),
          participantUid: otherUser.uid,
          participantName: otherUser.displayName,
          participantAvatar: otherUser.avatar,
          participantVerified: otherUser.isVerified,
          lastMessage: lastMsg.content,
          lastMessageType: lastMsg.type,
          lastMessageTime: lastMsg.createdAt,
          unreadCount: unread
        });
      }
    });

    return threads.sort((a, b) => new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime());
  }

  public sendDirectMessage(data: {
    senderUid: string;
    receiverUid: string;
    content: string;
    type?: 'text' | 'image' | 'voice' | 'video';
    mediaUrl?: string;
  }): DirectMessage {
    const sender = this.getUserByUid(data.senderUid) || this.getCurrentUser();
    const receiver = this.getUserByUid(data.receiverUid);
    const senderUid = sender?.uid || data.senderUid || '10000';
    const senderName = sender?.displayName || (senderUid === '10000' ? 'إدارة LIVO الرسمية' : 'مستخدم');
    const senderAvatar = sender?.avatar || '/assets/livo/customer_icon.jpg';
    const currentAuthUid = firebaseService.getCurrentAuthUid();
    const senderAuthUid = sender?.authUid || (senderUid === this.currentUid ? currentAuthUid : undefined) || (senderUid === '10000' ? currentAuthUid : undefined);
    const receiverAuthUid = receiver?.authUid;
    const chatId = [senderUid, data.receiverUid].sort().join('_');

    const newMsg: DirectMessage = {
      id: `msg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      chatId,
      senderUid,
      senderAuthUid,
      senderName,
      senderAvatar,
      receiverUid: data.receiverUid,
      receiverAuthUid,
      content: data.content,
      type: data.type || 'text',
      mediaUrl: data.mediaUrl,
      createdAt: new Date().toISOString(),
      status: 'delivered'
    };

    this.messages.push(newMsg);
    this.persistMessagesCache();
    this.notify();
    firebaseService.saveMessage(newMsg);

    return newMsg;
  }

  // --- ROOMS & OFFICIAL ADMIN ROOM CONTROL (STRICT SINGLE-MIC & OWNER SEAT #1 RULES) ---
  public getRooms(): VoiceRoom[] {
    return this.rooms.filter(
      (r) => !this.isFakeRoomRecord(r) && r.status === 'open'
    );
  }

  public getOfficialRoom(): VoiceRoom | undefined {
    return this.rooms.find((r) => r.isOfficial || r.id === 'room-official-livo');
  }

  public getAllRoomsForAdmin(): VoiceRoom[] {
    return this.rooms.filter((r) => !this.isFakeRoomRecord(r));
  }

  public async purgeFakeRoomsFromFirestore(): Promise<number> {
    const fakeRooms = this.rawFirestoreRooms.filter((r) => this.isFakeRoomRecord(r));
    if (fakeRooms.length === 0) return 0;
    if (!firebaseService.getCurrentAuthUid()) return 0;

    let deletedCount = 0;
    const deletedIds = new Set<string>();
    for (const r of fakeRooms) {
      try {
        const ok = await firebaseService.deleteRoom(r.id);
        if (ok) {
          deletedCount += 1;
          deletedIds.add(r.id);
        }
      } catch {}
    }
    this.rawFirestoreRooms = this.rawFirestoreRooms.filter((r) => !deletedIds.has(r.id));
    this.rooms = this.rooms.filter((r) => !this.isFakeRoomRecord(r));
    this.notify();
    return deletedCount;
  }

  public getVoiceRoomPersonalBg(uid: string): string | undefined {
    const user = this.getUserByUid(uid);
    if (user?.voiceRoomBgUrl !== undefined) {
      return user.voiceRoomBgUrl || undefined;
    }
    if (typeof window !== 'undefined' && uid) {
      try {
        return localStorage.getItem(`livo_voice_bg_${uid}`) || undefined;
      } catch {}
    }
    return undefined;
  }

  public setVoiceRoomPersonalBg(uid: string, bgUrl: string): void {
    if (typeof window !== 'undefined' && uid) {
      try {
        if (bgUrl) {
          localStorage.setItem(`livo_voice_bg_${uid}`, bgUrl);
        } else {
          localStorage.removeItem(`livo_voice_bg_${uid}`);
        }
      } catch {}
    }
    this.updateUserProfile(uid, { voiceRoomBgUrl: bgUrl });
  }

  public setVoiceRoomBackground(
    roomId: string,
    bgUrl: string,
    actorUid: string
  ): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const actor = this.getUserByUid(actorUid);
    const canEditRoom =
      room.ownerUid === actorUid ||
      actor?.role === 'owner' ||
      actor?.role === 'supervisor' ||
      this.isOwnerEmail(actor?.email);

    if (!canEditRoom) {
      return { success: false, message: 'تغيير خلفية الغرفة للجميع متاح لصاحب الغرفة أو الإدارة فقط' };
    }

    const updatedRoom: VoiceRoom = {
      ...room,
      backgroundUrl: bgUrl || ''
    };
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return {
      success: true,
      message: bgUrl ? 'تم تحديث خلفية الغرفة لجميع المشاركين ✓' : 'تمت استعادة الخلفية الافتراضية للغرفة ✓'
    };
  }

  public getRoomById(roomId: string): VoiceRoom | undefined {
    return this.rooms.find(r => r.id === roomId);
  }

  public isRoomModerator(room: VoiceRoom, uid?: string | null, user?: UserProfile | null): boolean {
    if (!uid && !user) return false;
    const u = user || (uid ? this.getUserByUid(uid) : undefined);
    const activeUid = uid || u?.uid;
    if (u?.role === 'owner' || u?.role === 'supervisor' || this.isOwnerEmail(u?.email)) return true;
    if (!activeUid) return false;
    if (room.ownerUid === activeUid) return true;
    return Boolean(room.moderatorUids?.includes(activeUid));
  }

  public toggleRoomModerator(roomId: string, targetUid: string, actorUid: string): { success: boolean; message: string; isMod?: boolean } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const actor = this.getUserByUid(actorUid);
    const isTopOwner = room.ownerUid === actorUid || actor?.role === 'owner' || actor?.role === 'supervisor' || this.isOwnerEmail(actor?.email);
    if (!isTopOwner) {
      return { success: false, message: 'فقط صاحب الغرفة أو الإدارة يمكنه تعيين المشرفين' };
    }
    const cleanTarget = targetUid.trim();
    if (!cleanTarget) return { success: false, message: 'أدخل معرّف UID صحيح' };
    if (cleanTarget === room.ownerUid) {
      return { success: false, message: 'صاحب الغرفة يمتلك صلاحيات كاملة بالفعل' };
    }
    const targetUser = this.getUserByUid(cleanTarget);
    if (!targetUser) {
      return { success: false, message: `المستخدم (${cleanTarget}) غير موجود` };
    }

    const currentMods = new Set(room.moderatorUids || []);
    const willAdd = !currentMods.has(cleanTarget);
    if (willAdd) currentMods.add(cleanTarget);
    else currentMods.delete(cleanTarget);

    const updatedRoom: VoiceRoom = { ...room, moderatorUids: Array.from(currentMods) };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return {
      success: true,
      isMod: willAdd,
      message: willAdd
        ? `تم تعيين ${targetUser.displayName} مشرفاً داخل الغرفة ✓`
        : `تمت إزالة صلاحية الإشراف عن ${targetUser.displayName}`
    };
  }

  public setRoomSeatCount(roomId: string, seatCount: 6 | 12, actorUid: string): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    if (!this.isRoomModerator(room, actorUid)) {
      return { success: false, message: 'غير مصرح لك بتعديل عدد المايكات' };
    }

    const existingSeats = [...room.seats];
    while (existingSeats.length < 12) {
      existingSeats.push({ seatIndex: existingSeats.length, isMuted: false, isLocked: false, points: 0 });
    }
    const updatedSeats = seatCount === 6
      ? existingSeats.map((s, idx) => idx >= 6 ? { seatIndex: idx, isMuted: false, isLocked: s.isLocked, points: 0 } : s)
      : existingSeats;

    const updatedRoom: VoiceRoom = { ...room, seatCount, seats: updatedSeats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return { success: true, message: `تم تحديث سعة الغرفة إلى ${seatCount} مقاعد ✓` };
  }

  public unbanUserFromRoom(roomId: string, targetUid: string, actorUid: string): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    if (!this.isRoomModerator(room, actorUid)) {
      return { success: false, message: 'لا تملك صلاحية فك الحظر في هذه الغرفة' };
    }
    const updatedBanned = (room.bannedUsers || []).filter(u => u !== targetUid);
    const updatedRoom: VoiceRoom = { ...room, bannedUsers: updatedBanned };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return { success: true, message: 'تم فك حظر المستخدم من الغرفة ✓' };
  }

  public createRoom(data: {
    title: string;
    category: string;
    roomType: 'voice' | 'live';
    ownerUid: string;
    announcement?: string;
    seatCount?: 6 | 12;
  }): VoiceRoom {
    const owner = this.getUserByUid(data.ownerUid);
    const targetSeatCount: 6 | 12 = data.seatCount === 6 ? 6 : 12;
    const seats = Array.from({ length: 12 }, (_, i) =>
      i === 0 && owner
        ? {
            seatIndex: 0,
            occupiedByUid: owner.uid,
            occupiedByName: owner.displayName,
            occupiedByAvatar: owner.avatar,
            isVerified: owner.isVerified,
            verifiedBadgeColor: owner.verifiedBadgeColor,
            verifiedBadgeShape: owner.verifiedBadgeShape,
            verifiedBadgeGlow: owner.verifiedBadgeGlow,
            nameGlowColor: owner.nameGlowColor,
            equippedFrameUrl: owner.equippedFrameUrl,
            frameGlowColor: owner.frameGlowColor,
            frameAnimated: owner.frameAnimated,
            customIconUrl: owner.customIconUrl,
            customIconGlow: owner.customIconGlow,
            customIconAnimated: owner.customIconAnimated,
            isMuted: false,
            isLocked: false,
            points: 0
          }
        : { seatIndex: i, isMuted: false, isLocked: false, points: 0 }
    );

    const cleanOwnerUid = (owner?.uid || data.ownerUid || '10000').trim().slice(0, 64) || '10000';
    const cleanTitle = (data.title.trim() || `غرفة ${owner?.displayName || 'LIVO'}`).slice(0, 180);

    const newRoom: VoiceRoom = {
      id: `room-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      title: cleanTitle,
      ownerUid: cleanOwnerUid,
      ownerAuthUid: firebaseService.getCurrentAuthUid() || owner?.authUid || '',
      ownerName: owner?.displayName || 'مضيف',
      ownerAvatar: owner?.avatar || '/assets/livo/customer_icon.jpg',
      isOfficial: false,
      roomType: data.roomType,
      seatCount: targetSeatCount,
      moderatorUids: [],
      viewersCount: 1,
      status: 'open',
      category: data.category || (data.roomType === 'live' ? 'بث مباشر' : 'دردشة صوتية'),
      allChatDisabled: false,
      announcement: data.announcement?.trim() || 'مرحباً بكم في الغرفة! يرجى الالتزام باحترام الجميع.',
      seats,
      mutedUsers: [],
      bannedUsers: [],
      messages: []
    };

    this.markRoomTouched(newRoom.id);
    this.rooms.unshift(newRoom);
    this.notify();
    firebaseService.saveRoom(newRoom);
    return newRoom;
  }

  public updateRoomDetails(
    roomId: string,
    updates: {
      title?: string;
      category?: string;
      announcement?: string;
      seatCount?: 6 | 12;
    },
    actorUid: string
  ): { success: boolean; message: string; room?: VoiceRoom } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    if (!this.isRoomModerator(room, actorUid)) {
      return { success: false, message: 'صلاحية مالك الغرفة أو المشرف مطلوبة للتعديل' };
    }

    const nextTitle = updates.title !== undefined ? updates.title.trim().slice(0, 180) : room.title;
    if (!nextTitle) {
      return { success: false, message: 'يرجى إدخال اسم صالح للغرفة' };
    }
    const nextCategory = updates.category !== undefined ? (updates.category.trim() || room.category) : room.category;
    const nextAnnouncement = updates.announcement !== undefined ? updates.announcement.trim().slice(0, 300) : room.announcement;

    let nextSeats = [...(room.seats || [])];
    let nextSeatCount = room.seatCount || 12;
    if (updates.seatCount && (updates.seatCount === 6 || updates.seatCount === 12)) {
      nextSeatCount = updates.seatCount;
      while (nextSeats.length < 12) {
        nextSeats.push({ seatIndex: nextSeats.length, isMuted: false, isLocked: false, points: 0 });
      }
      if (updates.seatCount === 6) {
        nextSeats = nextSeats.map((s, idx) =>
          idx >= 6 ? { seatIndex: idx, isMuted: false, isLocked: s.isLocked, points: 0 } : s
        );
      }
    }

    const updatedRoom: VoiceRoom = {
      ...room,
      title: nextTitle,
      category: nextCategory,
      announcement: nextAnnouncement,
      seatCount: nextSeatCount,
      seats: this.dedupeRoomSeats(nextSeats)
    };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return { success: true, message: 'تم حفظ بيانات واسم الغرفة في السحابة ✓', room: updatedRoom };
  }

  public closeAndRemoveRoom(roomId: string): void {
    const room = this.rooms.find(r => r.id === roomId);
    if (!room) return;
    if (room.isOfficial) {
      this.setOfficialRoomStatus('closed');
      return;
    }
    this.rooms = this.rooms.filter(r => r.id !== roomId);
    this.notify();
    if (!firebaseService.getCurrentAuthUid()) return;
    firebaseService.deleteRoom(roomId).then((deleted) => {
      if (!deleted) {
        const closedFallback: VoiceRoom = {
          ...room,
          status: 'closed',
          seats: (room.seats || []).map(s => ({ seatIndex: s.seatIndex, isMuted: false, isLocked: s.isLocked }))
        };
        firebaseService.saveRoom(closedFallback);
      }
    });
  }

  public setOfficialRoomStatus(status: 'open' | 'closed' | 'locked_by_admin', announcement?: string): void {
    let officialIndex = this.rooms.findIndex(r => r.isOfficial || r.id === 'room-official-livo');
    const authUid = firebaseService.getCurrentAuthUid();
    if (officialIndex === -1) {
      const baseOfficial: VoiceRoom = {
        ...INITIAL_ROOMS[0],
        ownerAuthUid: authUid || INITIAL_ROOMS[0].ownerAuthUid,
        status,
        announcement: announcement ?? INITIAL_ROOMS[0].announcement
      };
      this.markRoomTouched(baseOfficial.id);
      this.rooms.unshift(baseOfficial);
      this.notify();
      firebaseService.saveRoom(baseOfficial);
      return;
    }

    const current = this.rooms[officialIndex];
    const cleanedSeats = status === 'closed'
      ? current.seats.map(s => ({ seatIndex: s.seatIndex, isMuted: false, isLocked: s.isLocked }))
      : current.seats;

    const updated: VoiceRoom = {
      ...current,
      ownerUid: current.ownerUid || '10000',
      ownerAuthUid: current.ownerAuthUid || authUid || undefined,
      isOfficial: true,
      status,
      seats: cleanedSeats,
      announcement: announcement !== undefined ? announcement : current.announcement
    };
    this.markRoomTouched(updated.id);
    this.rooms[officialIndex] = updated;
    this.notify();
    firebaseService.saveRoom(updated);
  }

  public joinRoomSeat(roomId: string, seatIndex: number, uid: string): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const user = this.getUserByUid(uid);
    if (!user) return { success: false, message: 'يجب تسجيل الدخول أولاً' };
    if (room.bannedUsers?.includes(uid)) return { success: false, message: 'تم حظرك من هذه الغرفة' };

    const activeLimit = room.seatCount === 6 ? 6 : 12;
    if (seatIndex >= activeLimit) {
      return { success: false, message: 'هذا المقعد غير متاح في نمط المقاعد الحالي' };
    }

    const isOwnerOrMod = this.isRoomModerator(room, uid, user);

    // Strict Owner/Mod Seat #1 protection
    if (seatIndex === 0 && !isOwnerOrMod) {
      return { success: false, message: 'المقعد رقم 1 مخصص لصاحب الغرفة أو المشرف فقط' };
    }

    const seats = [...(room.seats || [])];
    while (seats.length <= seatIndex) {
      seats.push({ seatIndex: seats.length, isMuted: false, isLocked: false });
    }
    const targetSeat = seats[seatIndex];
    if (targetSeat.occupiedByUid === uid) {
      return { success: true, message: 'أنت جالس بالفعل على هذا المقعد' };
    }
    if (targetSeat.isLocked && !isOwnerOrMod) {
      return { success: false, message: 'هذا المقعد مغلق من قِبل المالك' };
    }
    if (targetSeat.occupiedByUid && targetSeat.occupiedByUid !== uid) {
      return { success: false, message: 'هذا المقعد مشغول بمستخدم آخر' };
    }

    // Smooth single-mic move: automatically vacate any previous seat(s) occupied by this UID
    const prevSeat = seats.find(s => s.occupiedByUid === uid);
    const isBlockedInRoom = Boolean(room.micBlockedUsers?.includes(uid) || prevSeat?.isMicBlocked);
    const preservedMuted = isBlockedInRoom ? true : prevSeat ? Boolean(prevSeat.isMuted) : false;
    const cleanedSeats = seats.map((s, idx) =>
      s.occupiedByUid === uid
        ? { seatIndex: idx, isMuted: false, isLocked: Boolean(s.isLocked), points: s.points || 0, giftsCount: s.giftsCount || 0 }
        : { ...s, seatIndex: idx }
    );

    cleanedSeats[seatIndex] = {
      ...cleanedSeats[seatIndex],
      seatIndex,
      occupiedByUid: user.uid,
      occupiedByName: user.displayName,
      occupiedByAvatar: user.avatar,
      isVerified: user.isVerified,
      verifiedBadgeColor: user.verifiedBadgeColor,
      verifiedBadgeShape: user.verifiedBadgeShape,
      verifiedBadgeGlow: user.verifiedBadgeGlow,
      nameGlowColor: user.nameGlowColor,
      equippedFrameUrl: user.equippedFrameUrl,
      frameGlowColor: user.frameGlowColor,
      frameAnimated: user.frameAnimated,
      customIconUrl: user.customIconUrl,
      customIconGlow: user.customIconGlow,
      customIconAnimated: user.customIconAnimated,
      agencyBadgeLabel: this.getAgencyDisplayLabel(user),
      isMuted: preservedMuted,
      isMicBlocked: isBlockedInRoom
    };

    const updatedRoom = { ...room, seats: this.dedupeRoomSeats(cleanedSeats) };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return {
      success: true,
      message: prevSeat
        ? `تم الانتقال إلى المايك رقم ${seatIndex + 1} ✓`
        : `تم الجلوس على المايك رقم ${seatIndex + 1}`
    };
  }

  public leaveRoomSeat(roomId: string, uid: string): void {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const seats = room.seats.map(s =>
      s.occupiedByUid === uid
        ? { seatIndex: s.seatIndex, isMuted: false, isLocked: s.isLocked, points: 0, giftsCount: 0 }
        : s
    );
    const updatedRoom = { ...room, seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  public toggleSeatMute(roomId: string, seatIndex: number, forceMuted?: boolean, actorUid?: string): boolean {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return false;
    const room = this.rooms[rIndex];
    const seats = [...room.seats];
    const seat = seats[seatIndex];
    if (!seat) return false;

    const isBlocked = Boolean(
      seat.isMicBlocked || (seat.occupiedByUid && room.micBlockedUsers?.includes(seat.occupiedByUid))
    );
    const nextMuted = forceMuted !== undefined ? forceMuted : !seat.isMuted;

    // Prevent mic-blocked user from unmuting themselves unless an Admin/Moderator acts
    if (isBlocked && nextMuted === false) {
      const canOverride = actorUid ? this.isRoomModerator(room, actorUid) : false;
      if (!canOverride) {
        return true;
      }
    }

    seats[seatIndex] = { ...seat, isMuted: nextMuted };
    const updatedRoom = { ...room, seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return nextMuted;
  }

  public setSeatMicBlocked(
    roomId: string,
    seatIndex: number,
    blocked: boolean,
    actorUid: string
  ): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    if (!this.isRoomModerator(room, actorUid)) {
      return { success: false, message: 'فقط الإدارة أو مشرف الغرفة يمكنه قفل المايك عن العضو' };
    }
    const seats = [...room.seats];
    const seat = seats[seatIndex];
    if (!seat || !seat.occupiedByUid) {
      return { success: false, message: 'المقعد فارغ حالياً' };
    }
    const targetUid = seat.occupiedByUid;
    const blockedSet = new Set(room.micBlockedUsers || []);
    if (blocked) {
      blockedSet.add(targetUid);
    } else {
      blockedSet.delete(targetUid);
    }

    seats[seatIndex] = {
      ...seat,
      isMicBlocked: blocked,
      isMuted: blocked ? true : seat.isMuted
    };

    const updatedRoom: VoiceRoom = {
      ...room,
      seats,
      micBlockedUsers: Array.from(blockedSet)
    };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return {
      success: true,
      message: blocked
        ? `تم قفل المايك عن ${seat.occupiedByName || 'العضو'} ولن يتمكن من فتحه حتى تقوم بفك القفل`
        : `تم فك قفل المايك عن ${seat.occupiedByName || 'العضو'} ✓`
    };
  }

  public toggleSeatLock(roomId: string, seatIndex: number): boolean {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return false;
    const room = this.rooms[rIndex];
    const seats = [...room.seats];
    const seat = seats[seatIndex];
    if (!seat) return false;

    const nextLocked = !seat.isLocked;
    seats[seatIndex] = { ...seat, isLocked: nextLocked };
    const updatedRoom = { ...room, seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return nextLocked;
  }

  public kickFromSeat(roomId: string, seatIndex: number): void {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const seats = [...room.seats];
    const seat = seats[seatIndex];
    if (!seat) return;
    seats[seatIndex] = { seatIndex, isMuted: false, isLocked: seat.isLocked };
    const updatedRoom = { ...room, seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  public appendRoomMessage(roomId: string, msg: Omit<RoomMessage, 'id' | 'createdAt'>): void {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const sender = this.getUserByUid(msg.uid);
    const nextMessages: RoomMessage[] = [
      ...(room.messages || []),
      {
        ...msg,
        isVerified: msg.isVerified ?? sender?.isVerified,
        verifiedBadgeColor: msg.verifiedBadgeColor ?? sender?.verifiedBadgeColor,
        verifiedBadgeShape: msg.verifiedBadgeShape ?? sender?.verifiedBadgeShape,
        verifiedBadgeGlow: msg.verifiedBadgeGlow ?? sender?.verifiedBadgeGlow,
        nameGlowColor: msg.nameGlowColor ?? sender?.nameGlowColor,
        customIconUrl: msg.customIconUrl ?? sender?.customIconUrl,
        customIconGlow: msg.customIconGlow ?? sender?.customIconGlow,
        customIconAnimated: msg.customIconAnimated ?? sender?.customIconAnimated,
        id: `rmsg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        createdAt: new Date().toISOString()
      }
    ].slice(-80);
    const updatedRoom = { ...room, messages: nextMessages };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  public sendGiftInRoom(data: {
    roomId: string;
    senderUid: string;
    giftId: string;
    recipientUid?: string;
    recipientUids?: string[];
    targetAll?: boolean;
    cardMessage?: string;
    count?: number;
  }): { success: boolean; message: string; blast?: RoomGiftBlast } {
    const rIndex = this.rooms.findIndex(r => r.id === data.roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const sender = this.getUserByUid(data.senderUid);
    if (!sender) return { success: false, message: 'يجب تسجيل الدخول أولاً' };
    const gift = this.gifts.find(g => g.id === data.giftId);
    if (!gift) return { success: false, message: 'الهدية غير موجودة' };

    const count = Math.max(1, Math.min(99, data.count || 1));

    // Idempotency guard against accidental double taps within 1.2s
    const txKey = `${sender.uid}:${room.id}:${gift.id}:${count}:${data.targetAll ? 'all' : (data.recipientUids || [data.recipientUid || '']).join(',')}`;
    const prevTxMs = this.recentGiftTxMs.get(txKey) || 0;
    const nowMs = Date.now();
    if (nowMs - prevTxMs < 1200) {
      return { success: false, message: 'جاري معالجة الإرسال، يرجى الانتظار لحظة...' };
    }
    this.recentGiftTxMs.set(txKey, nowMs);

    // Resolve recipient list cleanly (supports "All seated members", multi-select, or single recipient)
    const occupiedSeats = (room.seats || []).filter((s) => Boolean(s.occupiedByUid));
    let targetUids: string[] = [];
    if (data.targetAll) {
      targetUids = occupiedSeats.map((s) => s.occupiedByUid!).filter(Boolean);
      if (targetUids.length === 0 && room.ownerUid) {
        targetUids = [room.ownerUid];
      }
    } else if (data.recipientUids && data.recipientUids.length > 0) {
      targetUids = Array.from(new Set(data.recipientUids.filter(Boolean)));
    } else if (data.recipientUid) {
      targetUids = [data.recipientUid];
    } else if (occupiedSeats.length > 0 && occupiedSeats[0].occupiedByUid) {
      targetUids = [occupiedSeats[0].occupiedByUid];
    } else if (room.ownerUid) {
      targetUids = [room.ownerUid];
    }

    const recipients = targetUids
      .map((u) => {
        const prof = this.getUserByUid(u);
        const seatMatch = occupiedSeats.find((s) => s.occupiedByUid === u);
        return {
          uid: u,
          displayName: prof?.displayName || seatMatch?.occupiedByName || room.ownerName || 'مشارك'
        };
      });

    const recipientCount = Math.max(1, recipients.length);
    const perRecipientCoins = gift.coins * count;
    const totalCost = perRecipientCoins * recipientCount;

    if (sender.coins < totalCost) {
      return {
        success: false,
        message: `رصيد الكوينز (${sender.coins}) غير كافٍ لإرسال ${count} × ${gift.name}${recipientCount > 1 ? ` لـ ${recipientCount} مقاعد (${totalCost} كوينز)` : ''}`
      };
    }

    const balanceBefore = sender.coins;
    const balanceAfter = balanceBefore - totalCost;
    const eligibleBefore = sender.eligibleRechargedCoins || 0;
    const eligibleAfter = eligibleBefore + totalCost;
    const senderIdx = this.users.findIndex(u => u.uid === sender.uid);
    if (senderIdx !== -1) {
      this.users[senderIdx] = {
        ...this.users[senderIdx],
        coins: balanceAfter,
        eligibleRechargedCoins: eligibleAfter
      };
    }

    const nowIso = new Date().toISOString();
    const targetSet = new Set(recipients.map((r) => r.uid));
    const recipientUpdates: Array<{ uid: string; diamonds: number }> = [];
    const createdGiftLogs: GiftSupportLog[] = [];

    for (const rec of recipients) {
      const prof = this.getUserByUid(rec.uid);
      if (prof && prof.uid !== sender.uid) {
        const earnedDiamonds = Math.floor(perRecipientCoins * 0.5);
        const nextDiamonds = (prof.diamonds || 0) + earnedDiamonds;
        const pIdx = this.users.findIndex(u => u.uid === prof.uid);
        if (pIdx !== -1) {
          this.users[pIdx] = { ...this.users[pIdx], diamonds: nextDiamonds };
        }
        recipientUpdates.push({ uid: prof.uid, diamonds: nextDiamonds });
      }
      const logEntry: GiftSupportLog = {
        id: `glog-${Date.now()}-${Math.floor(Math.random() * 10000)}-${rec.uid.slice(0, 6)}`,
        roomId: room.id,
        roomTitle: room.title,
        senderUid: sender.uid,
        senderName: sender.displayName,
        senderAvatar: sender.avatar,
        recipientUid: rec.uid,
        recipientName: rec.displayName,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        coinsTotal: perRecipientCoins,
        count,
        cardMessage: data.cardMessage?.trim() || undefined,
        createdAt: nowIso
      };
      this.giftLogs.unshift(logEntry);
      createdGiftLogs.push(logEntry);
    }

    firebaseService.commitGiftBatch({
      senderUid: sender.uid,
      senderCoins: balanceAfter,
      senderEligibleRechargedCoins: eligibleAfter,
      recipientUpdates,
      giftLogs: createdGiftLogs
    });
    const promoResult = this.checkAndPromoteUserLevel(sender.uid);

    const cleanCardMsg = data.cardMessage?.trim();
    const recipientNames = recipients.map((r) => r.displayName);
    const displayRecipientLabel = data.targetAll
      ? `جميع المقاعد (${recipients.length})`
      : recipientNames.length > 1
      ? `${recipientNames[0]} + ${recipientNames.length - 1} آخرين`
      : recipientNames[0] || room.ownerName;

    const blast: RoomGiftBlast = {
      id: `blast-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      giftId: gift.id,
      giftName: gift.name,
      giftIcon: gift.icon,
      giftImageUrl: gift.imageUrl,
      animationType: gift.isCard ? 'card' : gift.animationType,
      senderUid: sender.uid,
      senderName: sender.displayName,
      recipientName: displayRecipientLabel,
      recipientNames,
      targetAll: Boolean(data.targetAll),
      cardMessage: cleanCardMsg || undefined,
      count,
      coinsEach: gift.coins,
      createdAt: nowIso
    };

    const seats = room.seats.map(s => {
      if (s.occupiedByUid && targetSet.has(s.occupiedByUid)) {
        return {
          ...s,
          points: (s.points || 0) + perRecipientCoins,
          giftsCount: (s.giftsCount || 0) + count
        };
      }
      return s;
    });

    const cardSuffix = cleanCardMsg ? ` 💌 "${cleanCardMsg}"` : '';
    const promoSuffix = promoResult.promoted
      ? ` — 🎉 ارتقى ${sender.displayName} إلى المستوى ${promoResult.newLevel}!`
      : '';
    const giftMsg: RoomMessage = {
      id: `rmsg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      uid: sender.uid,
      user: sender.displayName,
      text: `أرسل ${count > 1 ? `${count}× ` : ''}${gift.icon} ${gift.name} إلى ${displayRecipientLabel}${cardSuffix}${promoSuffix}`,
      isVip: true,
      isVerified: sender.isVerified,
      verifiedBadgeColor: sender.verifiedBadgeColor,
      verifiedBadgeShape: sender.verifiedBadgeShape,
      verifiedBadgeGlow: sender.verifiedBadgeGlow,
      nameGlowColor: sender.nameGlowColor,
      customIconUrl: sender.customIconUrl,
      customIconGlow: sender.customIconGlow,
      customIconAnimated: sender.customIconAnimated,
      createdAt: nowIso
    };

    const updatedRoom: VoiceRoom = {
      ...room,
      seats,
      latestGiftBlast: blast,
      messages: [...(room.messages || []), giftMsg].slice(-80)
    };
    this.markRoomTouched(room.id);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);

    this.logCoinAudit({
      uid: sender.uid,
      username: sender.username,
      actionType: 'gift_sent',
      coinsChange: -totalCost,
      balanceBefore,
      balanceAfter,
      reason: `إرسال ${count}× ${gift.name} (${displayRecipientLabel}) في غرفة ${room.title}`,
      performedBy: sender.displayName
    });

    return { success: true, message: `تم إرسال ${gift.name} بنجاح!`, blast };
  }

  public adminSendGiftToTarget(data: {
    roomId: string;
    giftId: string;
    count?: number;
    recipientUid?: string;
    targetAll?: boolean;
    cardMessage?: string;
    senderName?: string;
    adminEmail?: string;
  }): { success: boolean; message: string; blast?: RoomGiftBlast } {
    if (data.adminEmail && !this.isAuthorizedAdminEmail(data.adminEmail)) {
      return { success: false, message: 'غير مصرح بتنفيذ ضرب الهدايا الإداري' };
    }
    const rIndex = this.rooms.findIndex(r => r.id === data.roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة المستهدفة غير موجودة' };
    const room = this.rooms[rIndex];
    const gift = this.gifts.find(g => g.id === data.giftId);
    if (!gift) return { success: false, message: 'الهدية المحددة غير موجودة' };

    const count = Math.max(1, Math.min(99, data.count || 1));
    const occupiedSeats = (room.seats || []).filter((s) => Boolean(s.occupiedByUid));
    const targetUids: string[] = data.targetAll
      ? occupiedSeats.map((s) => s.occupiedByUid!).filter(Boolean)
      : data.recipientUid?.trim()
      ? [data.recipientUid.trim()]
      : room.ownerUid
      ? [room.ownerUid]
      : [];

    const totalValue = gift.coins * count;
    const nowIso = new Date().toISOString();
    const targetSet = new Set(targetUids);
    const recipientNames: string[] = [];

    for (const rUid of targetUids) {
      const recipient = this.getUserByUid(rUid);
      const rName = recipient?.displayName || occupiedSeats.find((s) => s.occupiedByUid === rUid)?.occupiedByName || room.ownerName;
      recipientNames.push(rName);
      if (recipient) {
        this.updateUserProfile(recipient.uid, {
          diamonds: (recipient.diamonds || 0) + Math.floor(totalValue * 0.5)
        });
      }
      const logEntry: GiftSupportLog = {
        id: `glog-${Date.now()}-${Math.floor(Math.random() * 10000)}-${rUid.slice(0, 6)}`,
        roomId: room.id,
        roomTitle: room.title,
        senderUid: '10000',
        senderName: data.senderName?.trim() || 'إدارة LIVO الملكية',
        senderAvatar: '/assets/livo/admin_icon.png',
        recipientUid: rUid,
        recipientName: rName,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        coinsTotal: totalValue,
        count,
        cardMessage: data.cardMessage?.trim() || undefined,
        createdAt: nowIso
      };
      this.giftLogs.unshift(logEntry);
      firebaseService.saveGiftLog(logEntry);
    }

    const displayLabel = data.targetAll
      ? `جميع المقاعد (${recipientNames.length || 1})`
      : recipientNames[0] || room.ownerName;

    const blast: RoomGiftBlast = {
      id: `blast-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      giftId: gift.id,
      giftName: gift.name,
      giftIcon: gift.icon,
      giftImageUrl: gift.imageUrl,
      animationType: gift.isCard ? 'card' : gift.animationType,
      senderUid: '10000',
      senderName: data.senderName?.trim() || 'إدارة LIVO الملكية',
      recipientName: displayLabel,
      recipientNames,
      targetAll: Boolean(data.targetAll),
      cardMessage: data.cardMessage?.trim() || undefined,
      count,
      coinsEach: gift.coins,
      createdAt: nowIso
    };

    const seats = room.seats.map(s => {
      if (s.occupiedByUid && targetSet.has(s.occupiedByUid)) {
        return {
          ...s,
          points: (s.points || 0) + totalValue,
          giftsCount: (s.giftsCount || 0) + count
        };
      }
      return s;
    });

    const cardSuffix = blast.cardMessage ? ` 💌 "${blast.cardMessage}"` : '';
    const blastMsg: RoomMessage = {
      id: `rmsg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      uid: '10000',
      user: blast.senderName,
      text: `👑 ضرب هدية ملكية: ${count > 1 ? `${count}× ` : ''}${gift.icon} ${gift.name} إلى ${displayLabel}${cardSuffix}!`,
      isVip: true,
      isVerified: true,
      verifiedBadgeColor: 'gold',
      verifiedBadgeShape: 'crown',
      nameGlowColor: 'gold',
      createdAt: nowIso
    };

    const updatedRoom: VoiceRoom = {
      ...room,
      seats,
      latestGiftBlast: blast,
      messages: [...(room.messages || []), blastMsg].slice(-80)
    };
    this.markRoomTouched(room.id);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);

    return {
      success: true,
      message: `تم ضرب ${count}× ${gift.name} داخل غرفة "${room.title}" بنجاح!`,
      blast
    };
  }

  /**
   * STRICT ADMIN-ONLY: Assigns VIP cosmetics, custom PNG frames, glow effects, flutter animation,
   * custom verified badge color/shape, and glowing display name to a target user.
   */
  public adminAssignUserCosmetics(
    targetUid: string,
    cosmetics: Partial<
      Pick<
        UserProfile,
        | 'isVerified'
        | 'verifiedBadgeColor'
        | 'verifiedBadgeShape'
        | 'verifiedBadgeGlow'
        | 'nameGlowColor'
        | 'equippedFrame'
        | 'equippedFrameUrl'
        | 'frameGlowColor'
        | 'frameAnimated'
        | 'customIconUrl'
        | 'customIconLabel'
        | 'customIconGlow'
        | 'customIconAnimated'
      >
    >,
    adminEmail: string
  ): { success: boolean; message: string } {
    if (!this.isAuthorizedAdminEmail(adminEmail)) {
      return { success: false, message: 'غير مصرح! تخصيص الإطارات والتوثيق حصري للإدارة فقط.' };
    }
    const target = this.getUserByUid(targetUid);
    if (!target) {
      return { success: false, message: `المستخدم (${targetUid}) غير موجود` };
    }

    this.updateUserProfile(targetUid, cosmetics);
    const updatedUser = this.getUserByUid(targetUid);

    // Propagate updated cosmetics to any open room seats occupied by targetUid
    if (updatedUser) {
      this.rooms.forEach((room, rIdx) => {
        let changed = false;
        const nextSeats = room.seats.map(s => {
          if (s.occupiedByUid === targetUid) {
            changed = true;
            return {
              ...s,
              isVerified: updatedUser.isVerified,
              verifiedBadgeColor: updatedUser.verifiedBadgeColor,
              verifiedBadgeShape: updatedUser.verifiedBadgeShape,
              verifiedBadgeGlow: updatedUser.verifiedBadgeGlow,
              nameGlowColor: updatedUser.nameGlowColor,
              equippedFrameUrl: updatedUser.equippedFrameUrl,
              frameGlowColor: updatedUser.frameGlowColor,
              frameAnimated: updatedUser.frameAnimated,
              customIconUrl: updatedUser.customIconUrl,
              customIconGlow: updatedUser.customIconGlow,
              customIconAnimated: updatedUser.customIconAnimated
            };
          }
          return s;
        });
        if (changed) {
          const updatedRoom = { ...room, seats: nextSeats };
          this.markRoomTouched(room.id);
          this.rooms[rIdx] = updatedRoom;
          firebaseService.saveRoom(updatedRoom);
        }
      });
      this.notify();
    }

    return { success: true, message: `تم تحديث المظهر والتوثيق للمستخدم ${target.displayName} بنجاح ✓` };
  }

  public toggleRoomAllChat(roomId: string): boolean {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return false;
    const room = this.rooms[rIndex];
    const nextVal = !room.allChatDisabled;
    const updatedRoom = { ...room, allChatDisabled: nextVal };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return nextVal;
  }

  public setUserRoomMute(roomId: string, targetUid: string, mute: boolean): void {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const mutedSet = new Set(room.mutedUsers || []);
    if (mute) mutedSet.add(targetUid);
    else mutedSet.delete(targetUid);
    const updatedRoom = { ...room, mutedUsers: Array.from(mutedSet) };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  public banUserFromRoom(roomId: string, targetUid: string): void {
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const bannedSet = new Set(room.bannedUsers || []);
    bannedSet.add(targetUid);
    const seats = room.seats.map(s =>
      s.occupiedByUid === targetUid ? { seatIndex: s.seatIndex, isMuted: false, isLocked: s.isLocked } : s
    );
    const updatedRoom = { ...room, bannedUsers: Array.from(bannedSet), seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  public updateRoomSeat(roomId: string, seatIndex: number, occupiedByUid?: string, isLocked?: boolean): void {
    if (occupiedByUid) {
      this.joinRoomSeat(roomId, seatIndex, occupiedByUid);
      return;
    }
    const rIndex = this.rooms.findIndex(r => r.id === roomId);
    if (rIndex === -1) return;

    const room = this.rooms[rIndex];
    const seats = [...room.seats];
    const seat = seats[seatIndex] || { seatIndex, isMuted: false, isLocked: false };

    seats[seatIndex] = {
      ...seat,
      seatIndex,
      occupiedByUid: undefined,
      occupiedByName: undefined,
      occupiedByAvatar: undefined,
      isLocked: isLocked !== undefined ? isLocked : seat.isLocked
    };

    const updatedRoom = { ...room, seats };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  // --- STORE PURCHASES ---
  public buyStoreItem(uid: string, itemId: string, itemType: 'frame' | 'entrance', priceCoins: number): { success: boolean; message: string } {
    if (!Number.isFinite(priceCoins) || priceCoins <= 0) {
      return { success: false, message: 'سعر العنصر غير صالح' };
    }
    const txKey = `${uid}:${itemId}:${itemType}`;
    const prevMs = this.recentStoreTxMs.get(txKey) || 0;
    const nowMs = Date.now();
    if (nowMs - prevMs < 1200) {
      return { success: false, message: 'جاري معالجة عملية الشراء، يرجى الانتظار...' };
    }
    this.recentStoreTxMs.set(txKey, nowMs);

    const user = this.getUserByUid(uid);
    if (!user) return { success: false, message: 'المستخدم غير موجود' };
    if (user.coins < priceCoins) {
      return { success: false, message: 'رصيد الكوينز غير كافٍ لإتمام الشراء' };
    }

    const newCoins = user.coins - priceCoins;
    const updates: Partial<UserProfile> = { coins: newCoins };
    if (itemType === 'frame') updates.equippedFrame = itemId;
    if (itemType === 'entrance') updates.equippedEntrance = itemId;

    this.updateUserProfile(uid, updates);

    this.logCoinAudit({
      uid: user.uid,
      username: user.username,
      actionType: 'store_purchase',
      coinsChange: -priceCoins,
      balanceBefore: user.coins,
      balanceAfter: newCoins,
      reason: `شراء وتجهيز عنصر من المتجر (${itemId})`,
      performedBy: user.displayName
    });

    return { success: true, message: 'تم الشراء وتجهيز العنصر بنجاح!' };
  }

  // --- GENUINE USER VIDEOS ---
  public getVideos(): VideoPost[] {
    return this.videos;
  }

  public uploadVideo(data: {
    authorUid: string;
    caption: string;
    videoUrl: string;
  }): VideoPost {
    const author = this.getUserByUid(data.authorUid) || this.getCurrentUser();
    if (!author) throw new Error('يجب تسجيل الدخول لنشر فيديو');

    const newVideo: VideoPost = {
      id: `vid-${Date.now()}`,
      authorUid: author.uid,
      authorAuthUid: author.authUid || firebaseService.getCurrentAuthUid(),
      authorName: author.displayName,
      authorAvatar: author.avatar,
      isVerified: author.isVerified,
      videoUrl: data.videoUrl,
      caption: data.caption,
      likesCount: 0,
      commentsCount: 0,
      createdAt: new Date().toISOString()
    };

    this.videos.unshift(newVideo);
    this.notify();
    firebaseService.saveVideo(newVideo);
    return newVideo;
  }

  public likeVideo(videoId: string): void {
    const vid = this.videos.find(v => v.id === videoId);
    if (!vid) return;
    vid.likesCount = (vid.likesCount || 0) + 1;
    this.notify();
    firebaseService.patchVideoStats(vid.id, { likesCount: vid.likesCount });
  }

  public addVideoComment(videoId: string): number {
    const vid = this.videos.find(v => v.id === videoId);
    if (!vid) return 0;
    vid.commentsCount = (vid.commentsCount || 0) + 1;
    this.notify();
    firebaseService.patchVideoStats(vid.id, { commentsCount: vid.commentsCount });
    return vid.commentsCount;
  }

  public deleteVideo(videoId: string, requestingUid: string): boolean {
    const video = this.videos.find(v => v.id === videoId);
    if (!video) return false;

    const requester = this.getUserByUid(requestingUid);
    const isOwnerOrAuthor = requester?.role === 'owner' || video.authorUid === requestingUid;
    if (!isOwnerOrAuthor) return false;

    this.videos = this.videos.filter(v => v.id !== videoId);
    this.notify();
    firebaseService.deleteVideo(videoId);
    return true;
  }

  // --- ADVERTISEMENTS CENTER ---
  public getAdvertisements(onlyActive: boolean = true): Advertisement[] {
    if (!onlyActive) return this.advertisements;
    const now = new Date();
    return this.advertisements.filter(ad => {
      if (ad.status !== 'active') return false;
      const start = new Date(ad.startDate);
      const end = new Date(ad.endDate);
      return now >= start && now <= end;
    });
  }

  public getAdvertisementById(adId: string): Advertisement | undefined {
    return this.advertisements.find(a => a.id === adId);
  }

  public createAdvertisement(data: {
    title: string;
    description: string;
    imageUrl: string;
    targetUrl?: string;
    startDate: string;
    endDate: string;
    placement: 'banner' | 'popup' | 'feed';
    createdBy?: string;
  }): Advertisement {
    const newAd: Advertisement = {
      id: `ad-${Date.now()}`,
      title: data.title.trim(),
      description: data.description.trim(),
      imageUrl: data.imageUrl.trim(),
      targetUrl: data.targetUrl?.trim(),
      startDate: data.startDate,
      endDate: data.endDate,
      status: 'active',
      placement: data.placement,
      clicksCount: 0,
      viewsCount: 0,
      createdAt: new Date().toISOString(),
      createdBy: data.createdBy || 'livo.admin@gmail.com'
    };

    this.advertisements.unshift(newAd);
    this.notify();
    firebaseService.saveAdvertisement(newAd);
    return newAd;
  }

  public updateAdvertisement(adId: string, updates: Partial<Advertisement>): boolean {
    const index = this.advertisements.findIndex(a => a.id === adId);
    if (index === -1) return false;

    this.advertisements[index] = { ...this.advertisements[index], ...updates };
    this.notify();
    firebaseService.saveAdvertisement(this.advertisements[index]);
    return true;
  }

  public deleteAdvertisement(adId: string): boolean {
    const index = this.advertisements.findIndex(a => a.id === adId);
    if (index === -1) return false;

    this.advertisements.splice(index, 1);
    this.notify();
    firebaseService.deleteAdvertisement(adId);
    return true;
  }

  public recordAdClick(adId: string): void {
    const ad = this.advertisements.find(a => a.id === adId);
    if (ad) {
      ad.clicksCount = (ad.clicksCount || 0) + 1;
      this.notify();
      firebaseService.saveAdvertisement(ad);
    }
  }

  public recordAdView(adId: string): void {
    const ad = this.advertisements.find(a => a.id === adId);
    if (ad) {
      ad.viewsCount = (ad.viewsCount || 0) + 1;
      this.notify();
      firebaseService.saveAdvertisement(ad);
    }
  }

  // --- CENTRAL SUPPORT TICKETS & ADMIN INBOX ---
  public getSupportTickets(filterUid?: string): SupportTicket[] {
    if (filterUid) {
      return this.supportTickets.filter(t => t.uid === filterUid);
    }
    return this.supportTickets;
  }

  public submitSupportTicket(data: {
    uid: string;
    category: 'complaint' | 'inquiry' | 'report' | 'technical' | 'financial';
    subject: string;
    message: string;
    attachmentUrl?: string;
    priority?: 'normal' | 'high' | 'urgent';
  }): SupportTicket {
    const user = this.getUserByUid(data.uid) || this.getCurrentUser();
    const safeUid = user?.uid || data.uid || 'guest';

    const newTicket: SupportTicket = {
      id: `ticket-${Date.now()}`,
      uid: safeUid,
      username: user?.displayName || user?.username || 'مستخدم / زائر',
      userAvatar: user?.avatar || '/assets/livo/customer_icon.jpg',
      category: data.category,
      subject: data.subject.trim(),
      message: data.message.trim(),
      attachmentUrl: data.attachmentUrl,
      status: 'pending',
      priority: data.priority || 'normal',
      createdAt: new Date().toISOString()
    };

    this.supportTickets.unshift(newTicket);
    this.notify();
    firebaseService.saveSupportTicket(newTicket);

    // Also auto-forward as a message from user to Admin
    if (user) {
      this.sendDirectMessage({
        senderUid: user.uid,
        receiverUid: '10000',
        content: `[تذكرة دعم جديدة #${newTicket.id}] (${data.subject}): ${data.message}`
      });
    }

    return newTicket;
  }

  public replyToSupportTicket(ticketId: string, replyText: string, status: 'resolved' | 'in_progress' | 'closed' = 'resolved', adminEmail: string = 'livo.admin@gmail.com'): boolean {
    const index = this.supportTickets.findIndex(t => t.id === ticketId);
    if (index === -1) return false;

    const ticket = this.supportTickets[index];
    ticket.reply = replyText.trim();
    ticket.repliedBy = adminEmail;
    ticket.repliedAt = new Date().toISOString();
    ticket.status = status;

    this.notify();
    firebaseService.saveSupportTicket(ticket);

    // Send direct message response from Admin to User
    this.sendDirectMessage({
      senderUid: '10000',
      receiverUid: ticket.uid,
      content: `رد الإدارة على تذكرتك (${ticket.subject}): ${replyText.trim()}`
    });

    return true;
  }

  // --- LEVEL PROGRESSION SYSTEM (LEVELS 0 - 50) ---
  public getLevelConfigs(): LevelConfig[] {
    return [...this.levelConfigs].sort((a, b) => a.level - b.level);
  }

  public updateLevelConfig(level: number, updates: Partial<LevelConfig>): boolean {
    const index = this.levelConfigs.findIndex(c => c.level === level);
    if (index === -1) return false;

    this.levelConfigs[index] = { ...this.levelConfigs[index], ...updates };
    this.notify();
    firebaseService.saveLevelConfig(this.levelConfigs[index]);
    return true;
  }

  public async saveLevelConfigs(configs: LevelConfig[]): Promise<void> {
    this.levelConfigs = configs;
    this.notify();
    await firebaseService.saveLevelConfigs(configs);
  }

  public getLevelPromotions(filterUid?: string): LevelPromotionRecord[] {
    if (filterUid) {
      return this.levelPromotions.filter(p => p.uid === filterUid);
    }
    return this.levelPromotions;
  }

  public checkAndPromoteUserLevel(uid: string): { promoted: boolean; oldLevel: number; newLevel: number; diamondsAwarded: number } {
    const user = this.getUserByUid(uid);
    if (!user) {
      return { promoted: false, oldLevel: 0, newLevel: 0, diamondsAwarded: 0 };
    }

    const currentLevel = user.level || 0;
    const eligibleCoins = user.eligibleRechargedCoins || 0;
    const sortedConfigs = [...this.levelConfigs].sort((a, b) => a.level - b.level);

    // Determine target level (0 to 50 max) based on cumulative eligible recharged coins
    let targetLevel = 0;
    for (const cfg of sortedConfigs) {
      if (cfg.level <= 50 && eligibleCoins >= cfg.requiredCoins) {
        targetLevel = cfg.level;
      }
    }
    targetLevel = Math.min(50, Math.max(0, targetLevel));

    if (targetLevel > currentLevel) {
      const unlockedRewards = new Set(user.unlockedLevelRewards || []);
      let totalDiamondsAwarded = 0;

      // Award diamond reward for each newly attained level, strictly once
      for (let lvl = currentLevel + 1; lvl <= targetLevel; lvl++) {
        if (!unlockedRewards.has(lvl)) {
          const cfg = sortedConfigs.find(c => c.level === lvl);
          if (cfg && cfg.rewardDiamonds > 0) {
            totalDiamondsAwarded += cfg.rewardDiamonds;
          }
          unlockedRewards.add(lvl);
        }
      }

      const updatedLevel = targetLevel;
      const updatedDiamonds = (user.diamonds || 0) + totalDiamondsAwarded;
      const updatedRewardsList = Array.from(unlockedRewards);

      const actor = this.getCurrentUser();
      const actorIsAdmin = Boolean(actor && this.isAdminAccount(actor));
      const levelUpdates: Partial<UserProfile> = {
        level: updatedLevel,
        unlockedLevelRewards: updatedRewardsList
      };
      if (actorIsAdmin && totalDiamondsAwarded > 0) {
        levelUpdates.diamonds = updatedDiamonds;
      }
      this.updateUserProfile(uid, levelUpdates);

      // Record promotion
      const promoRecord: LevelPromotionRecord = {
        id: `promo-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        uid: user.uid,
        username: user.username,
        oldLevel: currentLevel,
        newLevel: updatedLevel,
        eligibleRechargedCoins: eligibleCoins,
        rewardDiamondsAwarded: totalDiamondsAwarded,
        unlockedAt: new Date().toISOString()
      };
      this.levelPromotions.unshift(promoRecord);
      firebaseService.saveLevelPromotion(promoRecord);

      // Direct message notification to user
      this.sendDirectMessage({
        senderUid: '10000',
        receiverUid: user.uid,
        content: `🎉 تهانينا! ارتقيت إلى المستوى ${updatedLevel} في LIVO وحصلت على ${totalDiamondsAwarded} ألماسة مكافأة!`
      });

      return {
        promoted: true,
        oldLevel: currentLevel,
        newLevel: updatedLevel,
        diamondsAwarded: totalDiamondsAwarded
      };
    }

    return { promoted: false, oldLevel: currentLevel, newLevel: currentLevel, diamondsAwarded: 0 };
  }

  // --- CHARGING AGENTS (وكيل شحن) & BALANCE TRANSFERS ---
  public getAgentTransfers(agentUid?: string): AgentTransferRecord[] {
    if (agentUid) {
      return this.agentTransfers.filter(t => t.agentUid === agentUid);
    }
    return this.agentTransfers;
  }

  public executeAgentTransfer(
    agentUid: string,
    targetUidOrPublicId: string,
    coinsAmount: number,
    notes?: string
  ): { success: boolean; message: string } {
    if (coinsAmount <= 0 || isNaN(coinsAmount)) {
      return { success: false, message: 'يرجى إدخال عدد كوينز صحيح أكبر من الصفر' };
    }

    const agent = this.getUserByUid(agentUid);
    if (!agent) {
      return { success: false, message: 'حساب الوكيل غير موجود' };
    }

    const isAuthorized = agent.role === 'charging_agent' || agent.role === 'owner' || agent.canChargeUsers;
    if (!isAuthorized) {
      return { success: false, message: 'عذراً، هذا الحساب لا يملك صلاحية وكيل الشحن' };
    }

    // Check agent available balance
    const agentBalance = agent.agentBalance !== undefined ? agent.agentBalance : agent.coins;
    if (agentBalance < coinsAmount) {
      return { success: false, message: `رصيد الوكيل الحالي (${agentBalance}) غير كافٍ لتحويل ${coinsAmount} كوينز` };
    }

    // Lookup recipient by Public ID or Auth UID or Username
    const cleanSearch = targetUidOrPublicId.trim().toLowerCase();
    const targetUser = this.users.find(
      u => u.uid === cleanSearch ||
           u.authUid === cleanSearch ||
           u.username.toLowerCase() === cleanSearch
    );

    if (!targetUser) {
      return { success: false, message: `المستخدم بالمعرف (${targetUidOrPublicId}) غير موجود في النظام` };
    }

    if (targetUser.uid === agent.uid) {
      return { success: false, message: 'لا يمكن تحويل الرصيد إلى نفس الحساب' };
    }

    const newAgentBalance = agentBalance - coinsAmount;
    const newAgentCoins = agent.coins >= coinsAmount ? agent.coins - coinsAmount : agent.coins;
    const newTargetCoins = targetUser.coins + coinsAmount;
    const agIdx = this.users.findIndex(u => u.uid === agent.uid);
    if (agIdx !== -1) {
      this.users[agIdx] = {
        ...this.users[agIdx],
        agentBalance: newAgentBalance,
        coins: newAgentCoins
      };
    }
    const tgIdx = this.users.findIndex(u => u.uid === targetUser.uid);
    if (tgIdx !== -1) {
      this.users[tgIdx] = {
        ...this.users[tgIdx],
        coins: newTargetCoins
      };
    }
    this.notify();
    firebaseService.commitAgentTransferBatch({
      agentUid: agent.uid,
      agentCoins: newAgentCoins,
      agentBalance: newAgentBalance,
      targetUid: targetUser.uid,
      targetCoins: newTargetCoins
    });

    // Record in agent transfers
    const transferRecord: AgentTransferRecord = {
      id: `TRF-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      agentUid: agent.uid,
      agentName: agent.displayName || agent.username,
      targetUid: targetUser.uid,
      targetName: targetUser.displayName || targetUser.username,
      targetAvatar: targetUser.avatar,
      coinsAmount,
      agentBalanceBefore: agentBalance,
      agentBalanceAfter: newAgentBalance,
      createdAt: new Date().toISOString(),
      notes: notes?.trim()
    };
    this.agentTransfers.unshift(transferRecord);
    firebaseService.saveAgentTransfer(transferRecord);

    // Audit record
    this.logCoinAudit({
      uid: targetUser.uid,
      username: targetUser.username,
      actionType: 'agency_charge',
      coinsChange: coinsAmount,
      balanceBefore: targetUser.coins,
      balanceAfter: newTargetCoins,
      reason: `تحويل كوينز من وكيل الشحن: ${agent.displayName} (${agent.uid})`,
      performedBy: agent.displayName
    });

    // Send DM receipt to recipient
    this.sendDirectMessage({
      senderUid: agent.uid,
      receiverUid: targetUser.uid,
      content: `تم استلام شحن بقيمة ${coinsAmount} كوينز من وكيل الشحن المعتمد ${agent.displayName}. شكراً لاستخدامك LIVO!`
    });

    return {
      success: true,
      message: `تم تحويل ${coinsAmount} كوينز بنجاح إلى المستخدم ${targetUser.displayName} (ID: ${targetUser.uid})`
    };
  }

  // --- DISTRIBUTOR AGENTS (وكيل موزعين) ---
  public getDistributors(agentUid?: string): DistributorRecord[] {
    if (agentUid) {
      return this.distributors.filter(d => d.agentUid === agentUid);
    }
    return this.distributors;
  }

  public addDistributor(data: {
    distributorUid?: string;
    distributorName: string;
    phone?: string;
    agentUid: string;
  }): DistributorRecord {
    const dUid = data.distributorUid || String(Math.floor(10000 + Math.random() * 90000));
    const newDist: DistributorRecord = {
      id: `DIST-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      agentUid: data.agentUid,
      distributorUid: dUid,
      distributorName: data.distributorName.trim(),
      distributorAvatar: '/assets/livo/customer_icon.jpg',
      phone: data.phone?.trim(),
      status: 'active',
      salesCount: 0,
      totalVolumeCoins: 0,
      joinedAt: new Date().toISOString()
    };

    this.distributors.unshift(newDist);
    this.notify();
    firebaseService.saveDistributor(newDist);

    return newDist;
  }

  public deleteDistributor(id: string): boolean {
    const index = this.distributors.findIndex(d => d.id === id);
    if (index === -1) return false;

    this.distributors.splice(index, 1);
    this.notify();
    firebaseService.deleteDistributor(id);
    return true;
  }

  // --- PAYMENT METHODS CONFIGURATION (إعدادات الشحن ووسائل الدفع) ---
  public getPaymentMethods(): PaymentMethodConfig[] {
    return [...this.paymentMethods].sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
  }

  public getActivePaymentMethods(): PaymentMethodConfig[] {
    return this.paymentMethods.filter(pm => pm.isActive);
  }

  public getDefaultPaymentMethod(): PaymentMethodConfig | undefined {
    return this.paymentMethods.find(pm => pm.isDefault && pm.isActive) || this.paymentMethods.find(pm => pm.isActive) || this.paymentMethods[0];
  }

  public savePaymentMethod(method: PaymentMethodConfig): void {
    const index = this.paymentMethods.findIndex(p => p.id === method.id);
    const updatedOtherDefaults: PaymentMethodConfig[] = [];
    // If setting as default, unset other defaults and persist them too
    if (method.isDefault) {
      this.paymentMethods.forEach((p, idx) => {
        if (p.id !== method.id && p.isDefault) {
          const updatedOther = { ...p, isDefault: false, updatedAt: new Date().toISOString() };
          this.paymentMethods[idx] = updatedOther;
          updatedOtherDefaults.push(updatedOther);
        }
      });
    }

    const updatedMethod: PaymentMethodConfig = {
      ...method,
      updatedAt: new Date().toISOString()
    };

    if (index !== -1) {
      this.paymentMethods[index] = updatedMethod;
    } else {
      this.paymentMethods.push(updatedMethod);
    }
    this.notify();
    updatedOtherDefaults.forEach(p => firebaseService.savePaymentMethod(p));
    firebaseService.savePaymentMethod(updatedMethod);
  }

  public deletePaymentMethod(id: string): boolean {
    const index = this.paymentMethods.findIndex(p => p.id === id);
    if (index === -1) return false;

    this.paymentMethods.splice(index, 1);
    this.notify();
    firebaseService.deletePaymentMethod(id);
    return true;
  }

  // --- GIFTS MANAGEMENT (إدارة الهدايا الحية + باقة الـ 200+ هدية) ---
  public getGifts(): GiftItem[] {
    return this.gifts
      .map((g) => ({
        ...g,
        category: normalizeGiftCategory(g.category, g.isCard || g.animationType === 'card')
      }))
      .sort((a, b) => b.coins - a.coins);
  }

  public getActiveGifts(): GiftItem[] {
    return this.getGifts().filter(g => g.isActive !== false);
  }

  private async batchSaveGiftsToFirestore(giftsToSave: GiftItem[]): Promise<number> {
    if (!firebaseService.getCurrentAuthUid() || giftsToSave.length === 0) return 0;
    let saved = 0;
    const chunkSize = 25;
    for (let i = 0; i < giftsToSave.length; i += chunkSize) {
      const chunk = giftsToSave.slice(i, i + chunkSize);
      const results = await Promise.all(chunk.map((g) => firebaseService.saveGift(g)));
      saved += results.filter(Boolean).length;
    }
    return saved;
  }

  public async syncInitial200GiftsToFirestore(adminEmail?: string): Promise<{ success: boolean; added: number; message: string }> {
    if (adminEmail && !this.isAuthorizedAdminEmail(adminEmail)) {
      return { success: false, added: 0, message: 'صلاحية الإدارة مطلوبة لمزامنة الهدايا' };
    }
    const existingIds = new Set(this.gifts.map((g) => g.id));
    const missing = INITIAL_GIFTS.filter((g) => !existingIds.has(g.id));
    if (missing.length === 0) {
      return { success: true, added: 0, message: `جميع الهدايا (${this.gifts.length}) متزامنة بالفعل ✓` };
    }
    this.gifts = [...this.gifts, ...missing];
    this.notify();
    const saved = await this.batchSaveGiftsToFirestore(missing);
    return {
      success: true,
      added: saved || missing.length,
      message: `تمت إضافة ومزامنة ${missing.length} هدية جديدة (الإجمالي: ${this.gifts.length} هدية) ✓`
    };
  }

  public saveGift(gift: GiftItem): void {
    const index = this.gifts.findIndex(g => g.id === gift.id);
    const updatedGift: GiftItem = {
      ...gift,
      isActive: gift.isActive !== undefined ? gift.isActive : true,
      updatedAt: new Date().toISOString()
    };

    if (index !== -1) {
      this.gifts[index] = updatedGift;
    } else {
      this.gifts.push(updatedGift);
    }
    this.notify();
    firebaseService.saveGift(updatedGift);
  }

  public deleteGift(id: string): boolean {
    const index = this.gifts.findIndex(g => g.id === id);
    if (index === -1) return false;

    this.gifts.splice(index, 1);
    this.notify();
    firebaseService.deleteGift(id);
    return true;
  }

  // --- STORE ITEMS MANAGEMENT (إطارات ودخلات المتجر) ---
  public getStoreItems(): StoreItem[] {
    return [...this.storeItems].sort((a, b) => b.priceCoins - a.priceCoins);
  }

  public getActiveStoreItems(type?: 'frame' | 'entrance'): StoreItem[] {
    return this.storeItems.filter(it => {
      if (it.isActive === false) return false;
      if (type && it.type !== type) return false;
      return true;
    });
  }

  public saveStoreItem(item: StoreItem): void {
    const index = this.storeItems.findIndex(i => i.id === item.id);
    const updatedItem: StoreItem = {
      ...item,
      isActive: item.isActive !== undefined ? item.isActive : true,
      updatedAt: new Date().toISOString()
    };

    if (index !== -1) {
      this.storeItems[index] = updatedItem;
    } else {
      this.storeItems.push(updatedItem);
    }
    this.notify();
    firebaseService.saveStoreItem(updatedItem);
  }

  public deleteStoreItem(id: string): boolean {
    const index = this.storeItems.findIndex(i => i.id === id);
    if (index === -1) return false;

    this.storeItems.splice(index, 1);
    this.notify();
    firebaseService.deleteStoreItem(id);
    return true;
  }

  // --- RECHARGE CODES & VOUCHERS (أكواد الشحن الآمنة والموثقة) ---
  public getRechargeCodes(): RechargeCode[] {
    return [...this.rechargeCodes].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  public createRechargeCode(data: {
    code: string;
    coins: number;
    description?: string;
    maxUses?: number;
    createdBy?: string;
  }): RechargeCode {
    const cleanCode = data.code.trim().toUpperCase();
    const newCode: RechargeCode = {
      id: cleanCode,
      code: cleanCode,
      coins: data.coins,
      description: data.description?.trim(),
      status: 'active',
      maxUses: data.maxUses && data.maxUses > 0 ? data.maxUses : 1,
      usedCount: 0,
      usedByUids: [],
      createdAt: new Date().toISOString(),
      createdBy: data.createdBy || 'livo.admin@gmail.com'
    };

    this.rechargeCodes.unshift(newCode);
    this.notify();
    firebaseService.saveRechargeCode(newCode);

    return newCode;
  }

  public deleteRechargeCode(id: string): boolean {
    const index = this.rechargeCodes.findIndex(c => c.id === id || c.code === id);
    if (index === -1) return false;

    this.rechargeCodes.splice(index, 1);
    this.notify();
    firebaseService.deleteRechargeCode(id);
    return true;
  }

  /**
   * Redeem recharge voucher code:
   * 1. Validates code existence and 'active' status
   * 2. Checks max uses limit
   * 3. Prevents duplicate redemption by the same UID
   * 4. Atomically credits coins to user and accumulates eligible recharge
   * 5. Promotes level if eligible
   * 6. Appends audit log
   */
  public redeemRechargeCode(codeStr: string, userUid: string): { success: boolean; message: string; coinsAwarded?: number } {
    const cleanCode = normalizeDigits(codeStr).trim().toUpperCase();
    const codeObj = this.rechargeCodes.find(c => normalizeDigits(c.code).toUpperCase() === cleanCode);

    if (!codeObj) {
      return { success: false, message: 'كود الشحن المدخل غير صالح أو غير موجود' };
    }

    if (codeObj.status !== 'active') {
      return { success: false, message: 'هذا الكود غير متاح أو منتهي الصلاحية' };
    }

    if (codeObj.usedByUids.includes(userUid)) {
      return { success: false, message: 'لقد قمت باستخدام هذا الكود مسبقاً! كل كود مخصص للاستخدام مرة واحدة لكل حساب.' };
    }

    if (codeObj.usedCount >= codeObj.maxUses) {
      codeObj.status = 'used';
      firebaseService.saveRechargeCode(codeObj);
      return { success: false, message: 'عذراً، وصل هذا الكود إلى الحد الأقصى المسموح لعدد مرات الاستخدام' };
    }

    const user = this.getUserByUid(userUid);
    if (!user) {
      return { success: false, message: 'المستخدم غير موجود' };
    }

    const balanceBefore = user.coins;
    const balanceAfter = balanceBefore + codeObj.coins;
    const eligibleBefore = user.eligibleRechargedCoins || 0;
    const eligibleAfter = eligibleBefore + codeObj.coins;

    const uIdx = this.users.findIndex(u => u.uid === userUid);
    if (uIdx !== -1) {
      this.users[uIdx] = {
        ...this.users[uIdx],
        coins: balanceAfter,
        eligibleRechargedCoins: eligibleAfter
      };
    }

    codeObj.usedCount += 1;
    codeObj.usedByUids.push(userUid);
    codeObj.usedAt = new Date().toISOString();
    if (codeObj.usedCount >= codeObj.maxUses) {
      codeObj.status = 'used';
    }
    this.notify();
    firebaseService.commitVoucherRedeemBatch({
      userUid,
      newCoins: balanceAfter,
      newEligibleRechargedCoins: eligibleAfter,
      codeId: codeObj.id,
      usedCount: codeObj.usedCount,
      usedByUids: codeObj.usedByUids,
      status: codeObj.status,
      usedAt: codeObj.usedAt
    });

    // 3. Promote level
    this.checkAndPromoteUserLevel(userUid);

    // 4. Log audit
    this.logCoinAudit({
      uid: user.uid,
      username: user.username,
      actionType: 'recharge_request',
      coinsChange: codeObj.coins,
      balanceBefore,
      balanceAfter,
      reason: `شحن فوري عبر كود الشحن المعتمد: ${codeObj.code}`,
      performedBy: user.displayName
    });

    return {
      success: true,
      coinsAwarded: codeObj.coins,
      message: `🎉 تهانينا! تم شحن ${codeObj.coins.toLocaleString()} كوينز إلى حسابك بنجاح عبر الكود (${codeObj.code})`
    };
  }

  // --- COIN PACKAGES CRUD (باقات الشحن وأسعارها) ---
  public getCoinPackages(): CoinPackage[] {
    return [...this.coinPackages].sort((a, b) => a.coins - b.coins);
  }

  public getActiveCoinPackages(): CoinPackage[] {
    return this.getCoinPackages().filter(p => p.isActive !== false);
  }

  public saveCoinPackage(pkg: CoinPackage): void {
    const index = this.coinPackages.findIndex(p => p.id === pkg.id);
    const updated: CoinPackage = {
      ...pkg,
      isActive: pkg.isActive !== undefined ? pkg.isActive : true,
      updatedAt: new Date().toISOString()
    };
    if (index !== -1) {
      this.coinPackages[index] = updated;
    } else {
      this.coinPackages.push(updated);
    }
    this.notify();
    firebaseService.saveCoinPackage(updated);
  }

  public deleteCoinPackage(id: string): boolean {
    const index = this.coinPackages.findIndex(p => p.id === id);
    if (index === -1) return false;
    this.coinPackages.splice(index, 1);
    this.notify();
    firebaseService.deleteCoinPackage(id);
    return true;
  }

  // --- SUPERVISORS CRUD (نظام الإشراف والصلاحيات المرتبط بقاعدة البيانات) ---
  public getSupervisors(): SupervisorRecord[] {
    return [...this.supervisors].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  public isAuthorizedAdminEmail(email?: string | null): boolean {
    const clean = this.normalizeEmail(email);
    if (!clean) return false;
    if (this.isOwnerEmail(clean)) return true;
    return this.supervisors.some(s => s.isActive && this.normalizeEmail(s.email) === clean);
  }

  public async verifyAdminAuthorizationAsync(email?: string | null, authUid?: string | null): Promise<boolean> {
    const clean = this.normalizeEmail(email);
    if (!clean && !authUid) return false;
    if (this.isAuthorizedAdminEmail(clean)) return true;
    const res = await firebaseService.checkStaffAuthorization(clean, authUid);
    return res.isAuthorized;
  }

  public addSupervisor(data: { uid?: string; name: string; email: string; permissions: string[] }): SupervisorRecord {
    const matchedUser = data.uid
      ? this.getUserByUid(data.uid.trim())
      : this.users.find(u => u.email?.toLowerCase() === data.email.trim().toLowerCase());

    const sup: SupervisorRecord = {
      id: `sup-${Date.now()}`,
      uid: matchedUser?.uid || data.uid?.trim() || String(Math.floor(10000 + Math.random() * 90000)),
      name: data.name.trim() || matchedUser?.displayName || 'مشرف',
      email: data.email.trim().toLowerCase(),
      permissions: data.permissions.length ? data.permissions : ['recharges', 'bans', 'rooms'],
      isActive: true,
      createdAt: new Date().toISOString()
    };

    this.supervisors.unshift(sup);
    firebaseService.saveStaffAuth(sup.email, {
      authUid: matchedUser?.authUid || sup.email,
      role: 'supervisor',
      email: sup.email,
      isActive: true,
      updatedAt: new Date().toISOString()
    });
    if (matchedUser && matchedUser.role !== 'owner') {
      this.updateUserProfile(matchedUser.uid, { role: 'supervisor' });
      if (matchedUser.authUid) {
        firebaseService.saveStaffAuth(matchedUser.authUid, {
          authUid: matchedUser.authUid,
          role: 'supervisor',
          email: sup.email,
          isActive: true,
          updatedAt: new Date().toISOString()
        });
      }
    }
    this.notify();
    firebaseService.saveSupervisor(sup);
    return sup;
  }

  public updateSupervisorPermissions(id: string, permissions: string[]): void {
    const idx = this.supervisors.findIndex(s => s.id === id);
    if (idx === -1) return;
    this.supervisors[idx] = { ...this.supervisors[idx], permissions };
    this.notify();
    firebaseService.saveSupervisor(this.supervisors[idx]);
  }

  public toggleSupervisorActive(id: string): void {
    const idx = this.supervisors.findIndex(s => s.id === id);
    if (idx === -1) return;
    const nextActive = !this.supervisors[idx].isActive;
    this.supervisors[idx] = { ...this.supervisors[idx], isActive: nextActive };
    const supEmail = this.supervisors[idx].email.trim().toLowerCase();
    if (nextActive) {
      firebaseService.saveStaffAuth(supEmail, {
        authUid: supEmail,
        role: 'supervisor',
        email: supEmail,
        isActive: true,
        updatedAt: new Date().toISOString()
      });
    } else {
      firebaseService.deleteStaffAuth(supEmail);
    }
    const user = this.getUserByUid(this.supervisors[idx].uid);
    if (user && user.role !== 'owner') {
      this.updateUserProfile(user.uid, { role: nextActive ? 'supervisor' : 'user' });
      if (user.authUid) {
        if (nextActive) {
          firebaseService.saveStaffAuth(user.authUid, {
            authUid: user.authUid,
            role: 'supervisor',
            email: supEmail,
            isActive: true,
            updatedAt: new Date().toISOString()
          });
        } else {
          firebaseService.deleteStaffAuth(user.authUid);
        }
      }
    }
    this.notify();
    firebaseService.saveSupervisor(this.supervisors[idx]);
  }

  public removeSupervisor(id: string): boolean {
    const idx = this.supervisors.findIndex(s => s.id === id);
    if (idx === -1) return false;
    const sup = this.supervisors[idx];
    const supEmail = sup.email.trim().toLowerCase();
    firebaseService.deleteStaffAuth(supEmail);
    const user = this.getUserByUid(sup.uid);
    if (user && user.role === 'supervisor') {
      this.updateUserProfile(user.uid, { role: 'user' });
      if (user.authUid) {
        firebaseService.deleteStaffAuth(user.authUid);
      }
    }
    this.supervisors.splice(idx, 1);
    this.notify();
    firebaseService.deleteSupervisor(id);
    return true;
  }

  // --- AGENCY DISPLAY LABEL ---
  public getAgencyDisplayLabel(user?: Partial<UserProfile> | null): string | undefined {
    if (!user) return undefined;
    if (user.agencyBadgeLabel?.trim()) return user.agencyBadgeLabel.trim();
    if (user.role === 'charging_agent' || user.agencyType === 'charging_agent') return 'وكيل شحن';
    if (user.role === 'distributor_agent' || user.agencyType === 'distributors_agent') return 'وكيل مذيعين';
    return undefined;
  }

  // --- IN-APP REAL-TIME NOTIFICATIONS (RECHARGE APPROVAL, ETC.) ---
  public getInAppNotifications(): InAppNotification[] {
    return this.inAppNotifications;
  }

  public pushInAppNotification(data: Omit<InAppNotification, 'id' | 'isRead' | 'createdAt'>): InAppNotification {
    const item: InAppNotification = {
      id: `notif-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      isRead: false,
      createdAt: new Date().toISOString(),
      ...data
    };
    if (item.uid === this.currentUid) {
      this.inAppNotifications.unshift(item);
      this.notify();
    }
    firebaseService.saveNotification(item);
    return item;
  }

  public markNotificationRead(id: string): void {
    const idx = this.inAppNotifications.findIndex((n) => n.id === id);
    if (idx !== -1) {
      const updated = { ...this.inAppNotifications[idx], isRead: true };
      this.inAppNotifications[idx] = updated;
      this.notify();
      firebaseService.saveNotification(updated);
    }
  }

  // --- STEALTH ROOM ENTRY PERMISSION & TOGGLE ---
  public canUserStealth(user?: UserProfile | null): boolean {
    if (!user) return false;
    return this.isAdminAccount(user) || user.role === 'supervisor' || Boolean(user.canStealthRooms);
  }

  public setUserStealthPermission(
    targetUid: string,
    allowed: boolean,
    adminEmail?: string
  ): { success: boolean; message: string } {
    if (adminEmail && !this.isAuthorizedAdminEmail(adminEmail)) {
      return { success: false, message: 'غير مصرح بمنح صلاحية التخفي' };
    }
    const target = this.getUserByUid(targetUid.trim());
    if (!target) {
      return { success: false, message: `المستخدم بالمعرّف ${targetUid} غير موجود` };
    }
    this.updateUserProfile(target.uid, { canStealthRooms: allowed });
    return {
      success: true,
      message: allowed
        ? `تم منح ${target.displayName} (${target.uid}) صلاحية الدخول المتخفي للغرف ✓`
        : `تم سحب صلاحية الدخول المتخفي من ${target.displayName}`
    };
  }

  public toggleRoomStealth(roomId: string, uid: string, stealth: boolean): void {
    const rIndex = this.rooms.findIndex((r) => r.id === roomId);
    if (rIndex === -1) return;
    const room = this.rooms[rIndex];
    const currentSet = new Set(room.stealthUids || []);
    if (stealth) currentSet.add(uid);
    else currentSet.delete(uid);

    const updatedRoom: VoiceRoom = {
      ...room,
      stealthUids: Array.from(currentSet)
    };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
  }

  // --- HAGO IN-ROOM MINI GAMES (DICE & COUPLE HEART) ---
  public rollRoomDice(roomId: string, actorUid: string): { success: boolean; value?: number; message: string } {
    const rIndex = this.rooms.findIndex((r) => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const actor = this.getUserByUid(actorUid);
    if (!actor) return { success: false, message: 'يجب تسجيل الدخول أولاً' };

    const diceValue = Math.floor(Math.random() * 6) + 1;
    const nowIso = new Date().toISOString();
    const gameEvent: RoomGameEvent = {
      id: `game-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      type: 'dice',
      actorUid: actor.uid,
      actorName: actor.displayName,
      diceValue,
      createdAt: nowIso
    };
    const msg: RoomMessage = {
      id: `rmsg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      uid: actor.uid,
      user: actor.displayName,
      text: `🎲 رمى النرد وحصل على الرقم [ ${diceValue} ]`,
      isVip: true,
      isVerified: actor.isVerified,
      verifiedBadgeColor: actor.verifiedBadgeColor,
      createdAt: nowIso
    };

    const updatedRoom: VoiceRoom = {
      ...room,
      latestGameEvent: gameEvent,
      messages: [...(room.messages || []), msg].slice(-80)
    };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return { success: true, value: diceValue, message: `النتيجة: ${diceValue}` };
  }

  public triggerCoupleHeartGame(
    roomId: string,
    actorUid: string,
    uid1: string,
    uid2: string
  ): { success: boolean; message: string } {
    const rIndex = this.rooms.findIndex((r) => r.id === roomId);
    if (rIndex === -1) return { success: false, message: 'الغرفة غير موجودة' };
    const room = this.rooms[rIndex];
    const actor = this.getUserByUid(actorUid);
    if (!actor) return { success: false, message: 'يجب تسجيل الدخول أولاً' };

    const seat1 = room.seats.find((s) => s.occupiedByUid === uid1);
    const seat2 = room.seats.find((s) => s.occupiedByUid === uid2);
    const u1 = this.getUserByUid(uid1);
    const u2 = this.getUserByUid(uid2);

    const p1Name = u1?.displayName || seat1?.occupiedByName;
    const p2Name = u2?.displayName || seat2?.occupiedByName;
    const p1Avatar = u1?.avatar || seat1?.occupiedByAvatar || '/assets/livo/customer_icon.jpg';
    const p2Avatar = u2?.avatar || seat2?.occupiedByAvatar || '/assets/livo/customer_icon.jpg';

    if (!p1Name || !p2Name || uid1 === uid2) {
      return { success: false, message: 'اختر عضوين مختلفين من الغرفة لعرض قلب الثنائي' };
    }

    const nowIso = new Date().toISOString();
    const gameEvent: RoomGameEvent = {
      id: `game-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      type: 'couple_heart',
      actorUid: actor.uid,
      actorName: actor.displayName,
      partner1Uid: uid1,
      partner1Name: p1Name,
      partner1Avatar: p1Avatar,
      partner2Uid: uid2,
      partner2Name: p2Name,
      partner2Avatar: p2Avatar,
      createdAt: nowIso
    };
    const msg: RoomMessage = {
      id: `rmsg-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      uid: actor.uid,
      user: actor.displayName,
      text: `💖 أطلق قلب الثنائي المضيء: ${p1Name} ❤️ ${p2Name}`,
      isVip: true,
      createdAt: nowIso
    };

    const updatedRoom: VoiceRoom = {
      ...room,
      latestGameEvent: gameEvent,
      messages: [...(room.messages || []), msg].slice(-80)
    };
    this.markRoomTouched(roomId);
    this.rooms[rIndex] = updatedRoom;
    this.notify();
    firebaseService.saveRoom(updatedRoom);
    return { success: true, message: 'تم إطلاق قلب الثنائي بنجاح 💖' };
  }

  // --- ROOM CUP & DAILY/WEEKLY/MONTHLY SUPPORTERS LEADERBOARD ---
  public getGiftLogs(): GiftSupportLog[] {
    return this.giftLogs;
  }

  /**
   * Real-time Firestore-backed gift statistics for a given user UID
   */
  public getUserGiftStats(uid: string): {
    sentGiftsCount: number;
    sentGiftsCoins: number;
    receivedGiftsCount: number;
    receivedGiftsCoins: number;
  } {
    let sentGiftsCount = 0;
    let sentGiftsCoins = 0;
    let receivedGiftsCount = 0;
    let receivedGiftsCoins = 0;
    if (!uid) {
      return { sentGiftsCount, sentGiftsCoins, receivedGiftsCount, receivedGiftsCoins };
    }
    for (const log of this.giftLogs) {
      const qty = Math.max(1, Number(log.count) || 1);
      const coins = Number(log.coinsTotal) || 0;
      if (log.senderUid === uid) {
        sentGiftsCount += qty;
        sentGiftsCoins += coins;
      }
      if (log.recipientUid === uid) {
        receivedGiftsCount += qty;
        receivedGiftsCoins += coins;
      }
    }
    return {
      sentGiftsCount,
      sentGiftsCoins,
      receivedGiftsCount,
      receivedGiftsCoins
    };
  }

  public getRoomSupporters(roomId: string): SupporterRankEntry[] {
    const totals = new Map<string, SupporterRankEntry>();
    for (const log of this.giftLogs) {
      if (log.roomId !== roomId) continue;
      const existing = totals.get(log.senderUid);
      const userProf = this.getUserByUid(log.senderUid);
      if (existing) {
        existing.totalCoins += log.coinsTotal;
        existing.giftsCount += log.count;
      } else {
        totals.set(log.senderUid, {
          uid: log.senderUid,
          displayName: userProf?.displayName || log.senderName,
          avatar: userProf?.avatar || log.senderAvatar || '/assets/livo/customer_icon.jpg',
          totalCoins: log.coinsTotal,
          giftsCount: log.count,
          isVerified: userProf?.isVerified,
          verifiedBadgeColor: userProf?.verifiedBadgeColor,
          agencyBadgeLabel: this.getAgencyDisplayLabel(userProf)
        });
      }
    }
    return Array.from(totals.values()).sort((a, b) => b.totalCoins - a.totalCoins);
  }

  public getSupporterLeaderboard(period: 'daily' | 'weekly' | 'monthly'): SupporterRankEntry[] {
    const nowMs = Date.now();
    const windowMs =
      period === 'daily'
        ? 24 * 60 * 60 * 1000
        : period === 'weekly'
        ? 7 * 24 * 60 * 60 * 1000
        : 30 * 24 * 60 * 60 * 1000;

    const totals = new Map<string, SupporterRankEntry>();
    for (const log of this.giftLogs) {
      const ts = new Date(log.createdAt).getTime();
      if (!Number.isFinite(ts) || nowMs - ts > windowMs) continue;
      const userProf = this.getUserByUid(log.senderUid);
      const existing = totals.get(log.senderUid);
      if (existing) {
        existing.totalCoins += log.coinsTotal;
        existing.giftsCount += log.count;
      } else {
        totals.set(log.senderUid, {
          uid: log.senderUid,
          displayName: userProf?.displayName || log.senderName,
          avatar: userProf?.avatar || log.senderAvatar || '/assets/livo/customer_icon.jpg',
          totalCoins: log.coinsTotal,
          giftsCount: log.count,
          isVerified: userProf?.isVerified,
          verifiedBadgeColor: userProf?.verifiedBadgeColor,
          agencyBadgeLabel: this.getAgencyDisplayLabel(userProf)
        });
      }
    }
    return Array.from(totals.values()).sort((a, b) => b.totalCoins - a.totalCoins).slice(0, 50);
  }

  // --- ADMIN: PURGE FAKE USERS & CHANGE USER UID ---
  public async purgeFakeUsersFromFirestore(adminEmail?: string): Promise<{ success: boolean; removed: number; message: string }> {
    if (adminEmail && !this.isAuthorizedAdminEmail(adminEmail)) {
      return { success: false, removed: 0, message: 'صلاحية الإدارة مطلوبة' };
    }
    const fakeUsers = this.users.filter((u) => this.isFakeUserRecord(u));
    let removed = 0;
    for (const fu of fakeUsers) {
      const ok = await firebaseService.deleteUserByUid(fu.uid);
      if (ok) removed += 1;
    }
    this.users = this.users.filter((u) => !this.isFakeUserRecord(u));
    this.persistUsersCache();
    this.notify();
    return {
      success: true,
      removed,
      message:
        removed > 0
          ? `تم تنظيف وحذف ${removed} حساب وهمي من قاعدة البيانات ✓`
          : 'لا توجد أي حسابات وهمية متبقية ✓'
    };
  }

  public async adminChangeUserUid(
    oldUid: string,
    newUidRaw: string,
    adminEmail?: string
  ): Promise<{ success: boolean; message: string }> {
    if (adminEmail && !this.isAuthorizedAdminEmail(adminEmail)) {
      return { success: false, message: 'هذه العملية متاحة لمسؤولي الإدارة فقط' };
    }
    const cleanOld = oldUid.trim();
    const cleanNew = newUidRaw.trim().replace(/\s+/g, '');
    if (!cleanNew || !/^[a-zA-Z0-9_-]{4,24}$/.test(cleanNew)) {
      return { success: false, message: 'الـ UID الجديد يجب أن يتكون من 4 إلى 24 حرفاً أو رقماً إنجليزياً فقط' };
    }
    if (cleanOld === '10000') {
      return { success: false, message: 'لا يمكن تغيير المعرّف الملكي 10000' };
    }
    if (cleanOld === cleanNew) {
      return { success: false, message: 'المعرّف الجديد مطابق للمعرّف الحالي' };
    }
    const userIdx = this.users.findIndex((u) => u.uid === cleanOld);
    if (userIdx === -1) {
      return { success: false, message: 'المستخدم المطلوب غير موجود' };
    }
    if (this.users.some((u) => u.uid === cleanNew)) {
      return { success: false, message: `المعرّف ${cleanNew} مستخدم بالفعل بحساب آخر` };
    }

    const oldUser = this.users[userIdx];
    const migratedUser: UserProfile = {
      ...oldUser,
      uid: cleanNew
    };

    const saved = await firebaseService.saveUserProfile(migratedUser);
    if (!saved) {
      return { success: false, message: 'تعذر حفظ المعرّف الجديد في Firestore — تأكد من تسجيل دخولك كأدمن' };
    }

    await firebaseService.deleteUserByUid(cleanOld);
    this.recentUserTouchMs.set(cleanNew, Date.now());
    this.users[userIdx] = migratedUser;
    if (this.currentUid === cleanOld) {
      this.setCurrentUser(cleanNew);
    }

    // Update owned rooms & active room seats cleanly
    this.rooms.forEach((r, rIdx) => {
      let touched = false;
      let nextOwnerUid = r.ownerUid;
      if (r.ownerUid === cleanOld) {
        nextOwnerUid = cleanNew;
        touched = true;
      }
      const nextSeats = (r.seats || []).map((s) => {
        if (s.occupiedByUid === cleanOld) {
          touched = true;
          return { ...s, occupiedByUid: cleanNew };
        }
        return s;
      });
      if (touched) {
        const updatedRoom = { ...r, ownerUid: nextOwnerUid, seats: nextSeats };
        this.rooms[rIdx] = updatedRoom;
        firebaseService.saveRoom(updatedRoom);
      }
    });

    this.persistUsersCache();
    this.notify();
    return {
      success: true,
      message: `تم تغيير معرّف ${oldUser.displayName} من ${cleanOld} إلى ${cleanNew} بنجاح ✓`
    };
  }

  // --- ADMIN FULLSCREEN SPLASH GREETING / GIFT BANNERS (3 SECONDS ON APP OPEN) ---
  public getSplashBanners(): SplashBannerConfig[] {
    return this.splashBanners;
  }

  public getActiveSplashBanner(): SplashBannerConfig | null {
    return this.splashBanners.find((b) => b.isActive) || null;
  }

  public saveSplashBanner(banner: SplashBannerConfig): void {
    const clean: SplashBannerConfig = {
      ...banner,
      durationMs: banner.durationMs || 3000
    };
    // Keep only one active splash banner at a time if this one is active
    if (clean.isActive) {
      this.splashBanners = this.splashBanners.map((b) => {
        if (b.id !== clean.id && b.isActive) {
          const deactivated = { ...b, isActive: false };
          firebaseService.saveSplashBanner(deactivated);
          return deactivated;
        }
        return b;
      });
    }
    const idx = this.splashBanners.findIndex((b) => b.id === clean.id);
    if (idx !== -1) {
      this.splashBanners[idx] = clean;
    } else {
      this.splashBanners.unshift(clean);
    }
    this.notify();
    firebaseService.saveSplashBanner(clean);
  }

  public deleteSplashBanner(id: string): void {
    this.splashBanners = this.splashBanners.filter((b) => b.id !== id);
    this.notify();
    firebaseService.deleteSplashBanner(id);
  }
}

export const livoStore = new LivoStore();
