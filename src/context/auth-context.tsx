"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { AuthChangeEvent, Session, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { clearCompanyCache, primeUserRole } from "@/lib/db";
import { isPushSupported, rebindPushSubscription, unsubscribeFromPush } from "@/lib/push-client";
import type { Profile, Company, DriverLicenseEntry, NotificationPrefs } from "@/lib/types";
import { DEFAULT_NOTIFICATION_PREFS } from "@/lib/types";
import { avatarDisplayUrl } from "@/lib/avatar";
import { isMissingPhoneColumn } from "@/lib/phone";

interface AuthContextType {
  user: User | null;
  profile: Profile | null;
  company: Company | null;
  loading: boolean;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

/** Aynı cihazdan aktiflik bildirimi en fazla bu sıklıkta gönderilir. */
const ACTIVITY_PING_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Kullanıcının uygulamayı kullandığını sunucuya bildirir (profiles.last_active_at).
 * inactive-accounts cron'u 90 gün boyunca kimsenin kullanmadığı şirketleri
 * uyarıp siler; oturumu açık kalan kullanıcılar `last_sign_in_at`'i
 * güncellemediği için bu sinyal gerekli. Hata uygulamayı asla etkilemez.
 */
function pingActivity(userId: string) {
  if (typeof window === "undefined") return;
  const key = `ct:last-activity-ping:${userId}`;
  try {
    const last = Number(window.localStorage.getItem(key) || 0);
    if (Date.now() - last < ACTIVITY_PING_INTERVAL_MS) return;
    window.localStorage.setItem(key, String(Date.now()));
  } catch {
    // localStorage kapalıysa (gizli mod vb.) yine de gönder.
  }
  fetch("/api/auth/activity", { method: "POST", keepalive: true }).catch(() => {});
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  profile: null,
  company: null,
  loading: true,
  signOut: async () => {},
  refreshProfile: async () => {},
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [company, setCompany] = useState<Company | null>(null);
  const [loading, setLoading] = useState(true);
  const initializedRef = useRef(false);
  const loadProfileRef = useRef<(userId: string, metadataCompanyId?: string) => Promise<void>>(async () => {});

  useEffect(() => {
    const supabase = createClient();

    // Load profile directly via the browser Supabase client.
    // This avoids the cookie-timing race that occurs when an API route is called
    // immediately after signInWithPassword (cookies may not have reached the server yet).
    async function loadProfile(userId: string, metadataCompanyId?: string) {
      try {
        if (metadataCompanyId) {
          setCompany({ id: metadataCompanyId, name: "Yükleniyor...", createdAt: "", inviteCode: "" });
        }

        const cols = "id, company_id, role, full_name, department, avatar_url, notify_by_email, created_at, license_number, licenses, notification_prefs, companies(*)";
        let { data, error } = await supabase
          .from("profiles")
          .select(`${cols}, phone`)
          .eq("id", userId)
          .single<Record<string, unknown>>();
        // phone sütunu henüz yoksa (20261123_profile_phone.sql uygulanmamış)
        // profil yüklenemez hale gelmesin — telefonsuz tekrar oku.
        if (error && isMissingPhoneColumn(error)) {
          ({ data, error } = await supabase
            .from("profiles")
            .select(cols)
            .eq("id", userId)
            .single<Record<string, unknown>>());
        }

        if (error || !data) {
          console.error("loadProfile error:", error?.message ?? "no data");
          if (metadataCompanyId) return;
          setProfile(null);
          setCompany(null);
          return;
        }

        const comp = (
          Array.isArray(data.companies) ? data.companies[0] : data.companies
        ) as Record<string, string> | null | undefined;

        // db katmanı rolü buradan öğrensin — getMyVehicles() aynı sorguyu
        // bir kez daha yapmasın.
        primeUserRole(data.id as string, data.role as string);

        setProfile({
          id: data.id as string,
          companyId: data.company_id as string,
          role: data.role as "manager" | "operator" | "user",
          fullName: data.full_name as string,
          department: (data.department as string) || "",
          phone: (data.phone as string) || undefined,
          avatarUrl: avatarDisplayUrl(data.avatar_url),
          notifyByEmail: data.notify_by_email !== false,
          createdAt: data.created_at as string,
          licenseNumber: (data.license_number as string) || undefined,
          licenses: (data.licenses as DriverLicenseEntry[]) || [],
          notificationPrefs: (data.notification_prefs as NotificationPrefs) || DEFAULT_NOTIFICATION_PREFS,
        });

        if (comp?.id) {
          setCompany({
            id: comp.id,
            name: comp.name,
            createdAt: comp.created_at,
            inviteCode: comp.invite_code,
            timezone: comp.timezone,
          } as import("@/lib/types").Company);
          // Back-fill company_id into user metadata for faster loads next time
          if (!metadataCompanyId) {
            supabase.auth.updateUser({ data: { company_id: comp.id } })
              .catch((err: unknown) => console.error("Metadata migration failed:", err));
          }
        } else {
          setCompany(null);
        }
      } catch (err) {
        console.error("Failed to load profile", err);
        setProfile(null);
        setCompany(null);
      }
    }

    loadProfileRef.current = loadProfile;

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event: AuthChangeEvent, session: Session | null) => {
      console.log("Auth event:", event, session?.user?.id);
      const u = session?.user ?? null;
      setUser(u);

      if (event === "SIGNED_OUT") {
        clearCompanyCache();
        setProfile(null);
        setCompany(null);
        setLoading(false);
        initializedRef.current = true;
        // If the sign-out was triggered by a stale/invalid token, redirect to login
        if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
          window.location.href = "/login";
        }
      } else if (event === "TOKEN_REFRESHED" || event === "INITIAL_SESSION" || event === "SIGNED_IN") {
        // Uzun süre açık kalan sekmeler de token yenilerken aktif sayılsın.
        if (u) pingActivity(u.id);
        if (!initializedRef.current || event === "SIGNED_IN") {
          if (u) {
            // Unblock the UI immediately — pages can start fetching with companyId
            // from metadata without waiting for the full profile Supabase query.
            const metaCompanyId = u.user_metadata?.company_id as string | undefined;
            if (metaCompanyId) {
              // Partial company so requireCompanyId() returns instantly
              setCompany(prev => prev ?? { id: metaCompanyId, name: "", createdAt: "", inviteCode: "" });
            }
            setLoading(false);
            initializedRef.current = true;
            // Load full profile in background — updates profile + fills company name
            loadProfile(u.id, metaCompanyId).catch((err) =>
              console.error("Auth profile load failed:", err)
            );
            // Bu cihazda önceki bir hesaptan kalma push aboneliği varsa şimdiki
            // kullanıcıya yeniden ilişkilendir — aksi halde önceki hesabın
            // bildirimleri bu cihaza gelmeye devam eder (endpoint sunucuda hâlâ
            // eski user_id'ye kayıtlı olur).
            if (isPushSupported()) {
              rebindPushSubscription().catch(() => {});
            }
          } else {
            setProfile(null);
            setCompany(null);
            setLoading(false);
            initializedRef.current = true;
          }
        }
      } else {
        // Other events: USER_UPDATED, etc. — non-blocking profile refresh
        if (u) loadProfile(u.id, u.user_metadata?.company_id).catch(() => {});
        if (!initializedRef.current) {
          setLoading(false);
          initializedRef.current = true;
        }
      }
    });

    // Safety timeout: force-unblock the UI if Supabase events never fire.
    // 5s is enough — INITIAL_SESSION normally fires in < 500ms.
    const timer = setTimeout(() => {
      if (!initializedRef.current) {
        console.warn("Auth initialization timed out, forcing loading to false");
        setLoading(false);
        initializedRef.current = true;
      }
    }, 5000);

    return () => {
      subscription.unsubscribe();
      clearTimeout(timer);
    };
  }, []);

  const signOut = async () => {
    try {
      // Push aboneliğini önce (oturum hâlâ geçerliyken) kaldır — aksi halde bu
      // hesabın bildirimleri cihazda kalan aboneliğe gelmeye devam eder ve
      // sonraki kullanıcı yanlış hesabın bildirimlerini görür.
      await unsubscribeFromPush().catch(() => {});
      // Client-side first: clears in-memory session and removes cookies via browser client
      const supabase = createClient();
      await supabase.auth.signOut();
      // Server-side: ensures sb- cookies are wiped in the response
      await fetch("/api/auth/logout", { method: "POST" });
    } catch (err) {
      console.error("Sign out error", err);
    } finally {
      clearCompanyCache();
      setUser(null);
      setProfile(null);
      setCompany(null);
      if (typeof window !== "undefined") {
        window.location.href = "/?tanitim=1";
      }
    }
  };

  const refreshProfile = async () => {
    if (!user) return;
    await loadProfileRef.current(user.id, user.user_metadata?.company_id as string | undefined);
  };

  return (
    <AuthContext.Provider value={{ user, profile, company, loading, signOut, refreshProfile }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
