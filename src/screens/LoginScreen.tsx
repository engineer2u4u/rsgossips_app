import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { Mail, RefreshCw, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import LinearGradient from 'react-native-linear-gradient';
import LoadingSpinner from '../components/LoadingSpinner';

import { supabase } from '../utils/supabase';
import { invokeFn, EdgeFunctionError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import OnboardingCarousel from '../components/OnboardingCarousel';
import {clearAuthIntent} from '../lib/authIntent';
import RoleSelection from '../components/RoleSelection';
import InstagramConnect from '../components/InstagramConnect';
import InstagramHandleStep from '../components/InstagramHandleStep';
import SignUpForm from '../components/SignUpForm';
import BrandSignUpForm from '../components/BrandSignUpForm';
import CategorySelection from '../components/CategorySelection';
import Preferences from '../components/Preferences';
import SignInPhone from '../components/SignInPhone';
import VerifyOTP from '../components/VerifyOTP';
import {rememberRole} from '../utils/role-storage';

// "+918743898976" / "8743898976" → "+91 87438 98976"
function formatDisplayPhone(raw: string): string {
  const digits = String(raw || '')
    .replace(/\D/g, '')
    .replace(/^91/, '');
  if (digits.length < 5) return `+91 ${digits}`;
  return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
}

// verifyOtp throws this when the backend reports a structured error code
// (e.g. "no_user", "wrong_role"). Callers can branch on `.code` instead of
// parsing message strings.
class OtpError extends Error {
  code: string;
  /** Present on 'deactivated' — which account type is being brought back. */
  role?: 'brand' | 'influencer';
  constructor(code: string, message?: string, role?: 'brand' | 'influencer') {
    super(message || code);
    this.code = code;
    this.role = role;
  }
}

interface InstaProfile {
  username: string;
  profilePictureUrl?: string;
  followersCount?: number;
  followsCount?: number;
  mediaCount?: number;
  /** Handle signup only — public engagement from instagram-lookup. The
   *  OAuth path leaves these unset and gets real numbers from
   *  refresh-instagram instead. */
  engagementRate?: number;
  avgLikes?: number;
  avgComments?: number;
  accessToken?: string;
  tokenExpiresAt?: string;
}

type LoginRouteParams = {
  invited?: string;
  ref?: string;
  /** Skip the onboarding carousel and open the auth sheet directly. Set by
   *  every entry point from the guest marketplace — someone who tapped
   *  "Sign in" has already decided, and three slides of carousel first is
   *  not an introduction, it is an obstacle. */
  mode?: 'signin' | 'signup';
};

export default function LoginScreen() {
  const { t } = useTranslation();
  const navigation = useNavigation();
  const route = useRoute<RouteProp<{ Login: LoginRouteParams }, 'Login'>>();
  const {
    user: authedUser,
    role: authedRole,
    loading: authLoading,
    roleError,
    setRoleError,
  } = useAuth();

  // If AuthContext restored a session from AsyncStorage (cold start with a
  // persisted login), redirect past the login UI to the role-appropriate home.
  // navigation.reset (not navigate) so the back button can't return to Login.
  useEffect(() => {
    if (authLoading) return;
    if (!authedUser) return;
    const target = authedRole === 'brand' ? 'BrandHome' : 'InfluencerHome';
    // Only reset to a route this navigator actually has. Login now also
    // lives in the GUEST stack, which has no BrandHome — and resetting to a
    // missing route logs "action RESET was not handled by any navigator".
    // It is a no-op either way: RootStack swapping to the authed stack is
    // what really moves the user, and that stack's initialRouteName already
    // picks the right home for the role.
    const state = (navigation as any).getState?.();
    if (state?.routeNames?.includes(target)) {
      (navigation as any).reset({index: 0, routes: [{name: target}]});
    }
  }, [authLoading, authedUser, authedRole, navigation]);

  // --- INVITATION DEEP LINK (?invited=<handle>) ---
  // Tapping the admin email link opens the app at this screen with
  // route.params.invited set to the brand/influencer Instagram handle.
  // We resolve it via lookup-invitation, auto-set role + name, and jump
  // straight to the Instagram OAuth step. No skip — IG is mandatory.
  useEffect(() => {
    const handle = (route.params?.invited || '').trim();
    if (!handle) return;
    let cancelled = false;
    (async () => {
      setInvitationChecking(true);
      try {
        const data = await invokeFn<{
          found?: boolean;
          role?: 'brand' | 'influencer';
          status?: string;
          invitation?: {
            id: string;
            name: string;
            instagram_username: string;
            logo_url: string;
          };
        }>('lookup-invitation', { token: handle });
        if (cancelled) return;

        if (!data?.found) {
          setInvitationBlock({
            kind: 'invalid',
            title: t('ScreensLoginScreen.invitationNotRecognisedTitle'),
            message: t('ScreensLoginScreen.invitationNotRecognisedMessage', { handle }),
          });
          setFlow('signup');
          return;
        }
        if (data.status && data.status !== 'pending') {
          setInvitationBlock({
            kind: 'claimed',
            title: t('ScreensLoginScreen.invitationClaimedTitle'),
            message: t('ScreensLoginScreen.invitationClaimedMessage', { handle }),
          });
          setFlow('signin');
          return;
        }

        const inv = data.invitation!;
        setInvitation({
          id: inv.id,
          instagramHandle: (inv.instagram_username || handle).toLowerCase(),
        });
        setSignupData(prev => ({
          ...prev,
          role: data.role || prev.role,
          name: inv.name || prev.name,
        }));
        setFlow('signup');
        // Brands have no Instagram step any more; the invitation is claimed
        // by id in create-profile, so no handle match is needed for them.
        setStep((data.role || 'influencer') === 'brand' ? 3 : 2);
      } catch (e: any) {
        if (cancelled) return;
        setInvitationBlock({
          kind: 'error',
          title: t('ScreensLoginScreen.invitationVerifyErrorTitle'),
          message: e?.message || t('ScreensLoginScreen.invitationVerifyErrorMessage'),
        });
        setFlow('signup');
      } finally {
        if (!cancelled) setInvitationChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [route.params?.invited]);

  // --- UI & FLOW STATE ---
  // signin steps: 1=role, 2=instagram connect (auto-login)
  // signup steps: 1=role, 2=instagram connect, 3=profile form, 4=categories, 5=preferences
  const [flow, setFlow] = useState<'onboarding' | 'signin' | 'signup'>(
    'onboarding',
  );
  const [step, setStep] = useState(1);

  // ?mode=signin|signup — arriving from the guest marketplace. Skipped when
  // an invitation is in play: that flow drives `flow`/`step` itself and must
  // not be second-guessed. Role is deliberately NOT preset; signupData.role
  // feeds check-phone-exists, and force-routing a browsing brand into
  // creator sign-in earns them a "registered as a brand" error instead of a
  // single extra tap.
  const entryMode = route.params?.mode;
  useEffect(() => {
    if (route.params?.invited) return;
    if (entryMode === 'signin' || entryMode === 'signup') {
      setFlow(entryMode);
      setStep(1);
    }
  }, [entryMode, route.params?.invited]);

  // Can we get out of here? True whenever Login was pushed on top of
  // something — i.e. the whole guest marketplace. A sign-in screen with no
  // way back is the forced-registration dead end Apple rejected, so this
  // drives a visible dismiss affordance.
  const insets = useSafeAreaInsets();
  const canDismiss = (navigation as any).canGoBack?.() ?? false;
  const dismiss = useCallback(() => {
    // They chose not to sign in; whatever they were trying to do is over.
    clearAuthIntent();
    if ((navigation as any).canGoBack?.()) {
      navigation.goBack();
    } else {
      (navigation as any).navigate('InfluencerHome');
    }
  }, [navigation]);

  // The auth bottom-sheet's ScrollView — handed to the signup forms so their
  // scroll-to-invalid-field logic can drive the actual scroller (the forms'
  // own nested ScrollViews may not be the ones scrolling).
  const sheetScrollRef = useRef<ScrollView>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState('');
  const [error, setError] = useState('');

  // A role-scoped profile lookup that found nothing signs the user out and
  // lands them back here. Surface why — otherwise they bounce to Login with
  // no explanation and assume the OTP failed. Cleared once shown so it does
  // not reappear on the next attempt.
  useEffect(() => {
    if (roleError) {
      setError(roleError);
      setRoleError(null);
    }
  }, [roleError, setRoleError]);

  // --- AUTH STATE ---
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [pendingSession, setPendingSession] = useState<any>(null);
  // Set when the verifier reports a deactivated account. Holds the OTP the
  // user already typed so confirming costs one tap, not a fresh code.
  const [reactivationPending, setReactivationPending] = useState<{
    otpCode: string;
    role: 'brand' | 'influencer';
  } | null>(null);
  const [authUserId, setAuthUserId] = useState<string | null>(null);

  // --- INSTAGRAM STATE ---
  const [instaProfile, setInstaProfile] = useState<InstaProfile | null>(null);

  // --- INVITATION STATE ---
  // Set by the ?invited=<handle> deep-link lookup. `instagramHandle` is
  // the expected IG handle from the invitation row — used to enforce the
  // anti-fraud check during OAuth.
  const [invitation, setInvitation] = useState<{
    id: string;
    instagramHandle: string;
  } | null>(null);
  const [invitationBlock, setInvitationBlock] = useState<{
    kind: 'use-link' | 'claimed' | 'invalid' | 'error';
    title: string;
    message: string;
    inviteHandle?: string;
  } | null>(null);
  const [invitationChecking, setInvitationChecking] = useState(false);

  // --- SIGNUP DATA ---
  const [signupData, setSignupData] = useState({
    role: null as 'brand' | 'influencer' | null,
    name: '',
    categories: [] as string[],
    services: [] as string[],
  });

  // --- NAVIGATION ---
  const switchToSignIn = () => {
    setFlow('signin');
    setStep(1);
    setError('');
  };

  const switchToSignUp = () => {
    setFlow('signup');
    setStep(1);
    setError('');
  };

  const nextStep = () => setStep(s => s + 1);

  const closeAuth = () => {
    // Arrived from the marketplace? Go back to it. Dropping the visitor on
    // the onboarding carousel instead left them on a screen they never asked
    // for, with the way back one more tap away — which read as no way back
    // at all.
    if ((navigation as any).canGoBack?.()) {
      dismiss();
      return;
    }
    setFlow('onboarding');
    setStep(1);
    setError('');
    setPhone('');
    setOtp('');
    setInstaProfile(null);
  };

  // --- SHARED: Send OTP via WhatsApp ---
  const sendOtp = async (phoneNumber: string) => {
    const rawDigits = phoneNumber.replace(/\D/g, '');
    // Length-based, NOT startsWith('91') — Indian mobiles can legitimately
    // begin with 91 (e.g. 91136…); the old check skipped the country code
    // for them and the backend then couldn't match the verification proof.
    const formattedPhone = rawDigits.length === 10 ? `91${rawDigits}` : rawDigits;

    const { data, error: funcError } = await supabase.functions.invoke(
      'whatsapp-otp-sender',
      {
        body: {
          phone: formattedPhone,
          role: signupData.role || 'influencer',
        },
      },
    );

    if (funcError) throw new Error(funcError.message);
    if (data?.error) throw new Error(data.error);

    setPhone(`+${formattedPhone}`);
  };

  // Resend from the sign-in verify step. The bare `() => sendOtp(phone)`
  // this replaces swallowed rejections — when the backend refused with
  // "Too many OTP requests for this number. Try again in an hour." the
  // user saw nothing. Surface the failure through the shared error state.
  const handleResendOtp = async (phoneNumber: string) => {
    setError('');
    try {
      await sendOtp(phoneNumber);
    } catch (err: any) {
      setError(err?.message || t('ScreensLoginScreen.failedResendOtp'));
    }
  };

  // --- SHARED: Verify OTP & create session ---
  // mode="signin" makes the backend refuse to auto-create a user — sign-in
  // shouldn't silently spin up accounts. Backend returns { error: 'no_user' }
  // when the phone isn't registered and we're in signin mode; we surface that
  // as an OtpError so the caller can switch into sign-up cleanly.
  const verifyOtp = async (
    phoneNumber: string,
    otpCode: string,
    mode: 'signin' | 'signup' = 'signup',
    // Second pass only: the user has confirmed they want a deactivated
    // account brought back. The verifier refuses to do it silently.
    reactivate = false,
  ) => {
    const rawDigits = phoneNumber.replace(/\D/g, '');
    // Same length-based rule as sendOtp (see comment there).
    const fullPhone = `+${rawDigits.length === 10 ? `91${rawDigits}` : rawDigits}`;

    const { data, error: authError } = await supabase.functions.invoke(
      'whatsapp-otp-verifier',
      { body: { phone: fullPhone, otp: otpCode, mode, reactivate } },
    );

    if (authError) throw new Error(authError.message);
    if (data?.error) {
      throw new OtpError(data.error, data.message || data.error, data.role);
    }

    // Sign-up (Option A): the verifier only PROVES phone ownership now — no
    // auth user, no session yet. create-profile mints both atomically at
    // form submit. Nothing to stash here.
    if (mode === 'signup') {
      return data; // { success, phoneVerified, phone }
    }

    // Sign-in: verifier still returns a live session + user.
    setPendingSession(data.session);
    setAuthUserId(data.user.id);
    return data;
  };

  // ========================
  // SIGN IN FLOW HANDLERS
  // ========================
  // Sign-in is mobile-OTP based for both brands and influencers — Instagram
  // is only used for sign-UP. Web parity: commit 9da2224 + 247f99d.
  //
  // Step flow:
  //   1 → role
  //   2 → SignInPhone (calls check-phone-exists, then sends OTP, advances)
  //   3 → VerifyOTP (verifyOtp mode='signin', role-mismatch guard, set session)

  const handleSignInRoleSelected = (selectedRole: 'brand' | 'influencer') => {
    setSignupData(prev => ({ ...prev, role: selectedRole }));
    setError('');
    nextStep(); // -> step 2 (phone entry)
  };

  // Phone pre-check: if this number isn't on file, prompt to sign up instead.
  // If it's registered to the other role, tell the user before burning an OTP.
  // The check-phone-exists edge function also records unknown numbers in
  // public.leads — web commit 247f99d.
  const handleSignInSendOtp = async (phoneNumber: string) => {
    setLoading(true);
    setLoadingMsg(t('ScreensLoginScreen.checkingYourNumber'));
    setError('');
    try {
      // invokeFn (vs supabase.functions.invoke) so we get a hard 20s timeout —
      // the supabase-js helper on RN can hang forever on a dropped connection.
      const check = await invokeFn<{
        exists?: boolean;
        match?: boolean;
        role?: string;
        error?: string;
      }>('check-phone-exists', {
        phone: phoneNumber,
        role: signupData.role,
      });

      if (!check?.exists) {
        setError(t('ScreensLoginScreen.doesNotExist'));
        setLoading(false);
        return;
      }

      if (check.match === false) {
        const otherRole = check.role === 'brand'
          ? t('ScreensLoginScreen.roleBrand')
          : t('ScreensLoginScreen.roleInfluencer');
        setError(
          t('ScreensLoginScreen.registeredAsOtherRole', { role: otherRole }),
        );
        setLoading(false);
        return;
      }

      setLoadingMsg(t('ScreensLoginScreen.sendingOtp'));
      await sendOtp(phoneNumber);
      setOtp('');
      nextStep(); // -> step 3 (verify)
    } catch (err: any) {
      if (err instanceof EdgeFunctionError) {
        setError(err.message);
      } else {
        setError(err?.message || t('ScreensLoginScreen.failedSendOtp'));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSignInVerifyOtp = async (otpCode: string, reactivate = false) => {
    setLoading(true);
    setLoadingMsg(
      reactivate
        ? t('ScreensLoginScreen.reactivating')
        : t('ScreensLoginScreen.verifying'),
    );
    setError('');
    try {
      const data = await verifyOtp(phone, otpCode, 'signin', reactivate);

      // Role-mismatch defence in depth. The pre-check above catches this in
      // the happy path, but a tampered or stale client could still get here
      // pointed at the wrong role — refuse the sign-in outright instead of
      // landing the user in the wrong dashboard.
      const detectedRole = data?.user?.role;
      const requestedRole = signupData.role;
      if (detectedRole && requestedRole && detectedRole !== requestedRole) {
        const otherRole = detectedRole === 'brand'
          ? t('ScreensLoginScreen.roleBrand')
          : t('ScreensLoginScreen.roleInfluencer');
        const wanted = requestedRole === 'brand'
          ? t('ScreensLoginScreen.roleBrand')
          : t('ScreensLoginScreen.roleInfluencer');
        setError(
          t('ScreensLoginScreen.registeredAsOtherRoleMismatch', { role: otherRole, wanted }),
        );
        setLoading(false);
        return;
      }

      setReactivationPending(null);
      setLoadingMsg(t('ScreensLoginScreen.settingUpSession'));
      // Remember the role BEFORE the session lands. setSession fires
      // onAuthStateChange, which calls fetchProfile — and that reads the
      // remembered role to scope its check-profile lookup to one table.
      // Writing it after would leave the very first lookup unscoped.
      await rememberRole(detectedRole || requestedRole);
      await supabase.auth.setSession({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
      const target = (detectedRole || requestedRole) === 'brand'
        ? 'BrandHome'
        : 'InfluencerHome';
      // reset (not navigate) — clears the auth stack so swipe-back can't
      // surface a stale BrandHome / InfluencerHome from a prior session.
      // Guarded: from the guest stack that route does not exist, and the
      // stack swap handles it. See the restore effect above.
      const navState = (navigation as any).getState?.();
      if (navState?.routeNames?.includes(target)) {
        (navigation as any).reset({index: 0, routes: [{name: target}]});
      }
    } catch (err: any) {
      if (err instanceof OtpError && err.code === 'deactivated') {
        // Deactivating from the app used to be a one-way door: the app had
        // no reactivation path at all, so the only way back in was the
        // website. Hold the code the user already typed and ask them to
        // confirm — the verifier refuses to reactivate without it.
        setReactivationPending({otpCode, role: err.role || signupData.role || 'influencer'});
        setError('');
        setLoading(false);
        return;
      }
      if (err instanceof OtpError && err.code === 'no_user') {
        // Backend says no account on this phone — bounce to sign-up.
        setError('');
        setFlow('signup');
        setStep(1);
        setLoading(false);
        return;
      }
      setError(err?.message || t('ScreensLoginScreen.failedVerifyOtp'));
      setLoading(false);
      return;
    }
  };

  // ========================
  // SIGN UP FLOW HANDLERS
  // ========================

  // Step 2 for creators is the Instagram step. It opens on the handle
  // lookup (no permission asked); "Connect Instagram instead" switches to
  // the OAuth component for creators who want the verified badge now.
  const [igMode, setIgMode] = useState<'handle' | 'oauth'>('handle');

  const handleSignUpRoleSelected = (selectedRole: 'brand' | 'influencer') => {
    setSignupData(prev => ({ ...prev, role: selectedRole }));
    // Brands go straight to their form: Instagram is not asked of them.
    setStep(selectedRole === 'brand' ? 3 : 2);
  };

  const handleSignUpInstagramConnect = async (profile: InstaProfile) => {
    // Refuse to advance past the Instagram step without a usable profile.
    // The InstagramConnect component already guards against this, but a
    // second check here means the row can never land with a token-only
    // half-state that breaks the next sign-in.
    if (!profile?.username) {
      setError(t('ScreensLoginScreen.instagramNoUsername'));
      return;
    }

    // Invitation flow: the user proved invitation ownership by tapping
    // the email link. Verify the OAuth'd handle matches the invitation
    // (case-insensitive) — prevents claiming a brand invitation with a
    // personal IG account by accident.
    if (invitation?.instagramHandle) {
      const oauthHandle = profile.username.toLowerCase();
      if (oauthHandle !== invitation.instagramHandle) {
        setError(
          t('ScreensLoginScreen.invitationHandleMismatch', {
            expected: invitation.instagramHandle,
            actual: profile.username,
          }),
        );
        return;
      }
      setInstaProfile(profile);
      nextStep();
      return;
    }

    // Non-invitation signup: if the OAuth'd handle matches a pending
    // invitation we don't know about (user signed up directly instead of
    // via the email link), bounce them to a "Use your invitation link"
    // screen so they don't end up with a duplicate account.
    try {
      const data = await invokeFn<{
        found?: boolean;
        status?: string;
      }>('lookup-invitation', { token: profile.username });
      if (data?.found && data?.status === 'pending') {
        setInstaProfile(null);
        setInvitationBlock({
          kind: 'use-link',
          title: t('ScreensLoginScreen.useInvitationTitle'),
          message: t('ScreensLoginScreen.useInvitationMessage', { handle: profile.username }),
          inviteHandle: profile.username,
        });
        return;
      }
    } catch (_) {
      // Soft-fail — don't block sign-up on a lookup outage.
    }

    setInstaProfile(profile);
    nextStep(); // -> step 3 (profile form)
  };

  const handleSignUpFormSubmit = async (formData: any) => {
    setSignupData(prev => ({ ...prev, ...formData }));
    setLoading(true);
    setLoadingMsg(t('ScreensLoginScreen.creatingYourAccount'));
    setError('');

    try {
      const storagePhone = phone.replace(/\D/g, '').slice(-10);
      const table =
        signupData.role === 'brand' ? 'brand_profiles' : 'influencer_profiles';

      // Option A: no userId yet — create-profile creates the auth user AND
      // the profile atomically, keyed off the phone proof minted at OTP
      // verify, and returns the new userId + a session.
      const createBody: any = {
        table,
        phone: storagePhone,
        name: formData.name || signupData.name,
        gstinData: formData.gstinData || null,
        invitationId: invitation?.id || null,
        // Refer & Earn attribution — read once from the deep link on
        // page load, passed straight through to create-profile. Guarded
        // server-side against self-referral + inactive referrer, so an
        // empty / bad code is a silent no-op.
        referralCode: route.params?.ref || null,
        // Non-crypto stable device fingerprint for the anti-fraud
        // attribution on the referral row. RN's Platform + Dimensions +
        // timezone give us enough variance to flag duplicate installs
        // on the same physical device without leaking identifying data.
        deviceFingerprint: (() => {
          try {
            const {Platform, Dimensions} = require('react-native');
            const {width, height} = Dimensions.get('screen');
            const parts = [
              Platform.OS || '',
              String(Platform.Version || ''),
              String(width),
              String(height),
              Intl?.DateTimeFormat?.().resolvedOptions?.().timeZone || '',
            ].join('|');
            let h = 0;
            for (let i = 0; i < parts.length; i++) {
              h = ((h << 5) - h + parts.charCodeAt(i)) | 0;
            }
            return String(h >>> 0);
          } catch {
            return null;
          }
        })(),
      };

      // Add Instagram data if available
      if (instaProfile) {
        createBody.username = instaProfile.username || '';
        createBody.instagram = instaProfile.username || '';
        createBody.profilePictureUrl = instaProfile.profilePictureUrl || '';
        createBody.followersCount = instaProfile.followersCount || 0;
        createBody.followsCount = instaProfile.followsCount || 0;
        createBody.mediaCount = instaProfile.mediaCount || 0;
        // Only the handle step carries these. The OAuth path gets its
        // engagement from refresh-instagram, which create-profile triggers
        // when a token is present, so 0 here is correct for that path —
        // create-profile writes them only when they are above zero.
        createBody.engagementRate = instaProfile.engagementRate || 0;
        createBody.avgLikes = instaProfile.avgLikes || 0;
        createBody.avgComments = instaProfile.avgComments || 0;
        createBody.instagramAccessToken = instaProfile.accessToken || '';
        createBody.instagramTokenExpiresAt = instaProfile.tokenExpiresAt || '';
      }

      const { data: createResult, error: createError } =
        await supabase.functions.invoke('create-profile', {
          body: createBody,
        });

      if (createError) throw new Error(createError.message);
      if (createResult?.error) throw new Error(createResult.error);

      // create-profile now returns the freshly-created userId + session.
      const newUserId = createResult?.userId;
      const newSession = createResult?.session;
      if (!newUserId)
        throw new Error(t('ScreensLoginScreen.accountCreationIncomplete'));
      setAuthUserId(newUserId);

      if (newSession?.access_token) {
        setPendingSession(newSession);
        setLoadingMsg(t('ScreensLoginScreen.settingUpSessionDots'));
        // Same ordering as sign-in: remember the role before setSession, so
        // the fetchProfile it triggers scopes its lookup to the right table.
        await rememberRole(signupData.role);
        await supabase.auth.setSession({
          access_token: newSession.access_token,
          refresh_token: newSession.refresh_token,
        });
      }

      if (signupData.role === 'brand') {
        // Brands go straight to dashboard. reset (not navigate) so the
        // signup stack doesn't linger underneath the home screen.
        setLoadingMsg(t('ScreensLoginScreen.redirectingToDashboard'));
        (navigation as any).reset({index: 0, routes: [{name: 'BrandHome'}]});
        return;
      }

      setLoading(false);
      nextStep(); // -> step 4 (categories)
    } catch (err: any) {
      setError(err.message || t('ScreensLoginScreen.failedCreateAccount'));
      setLoading(false);
    }
  };

  const handleCategorySelection = (selectedCategories: string[]) => {
    setSignupData(prev => ({ ...prev, categories: selectedCategories }));
    nextStep(); // -> step 5 (preferences/services)
  };

  const handlePreferences = async (preferencesData: { services: string[] }) => {
    setSignupData(prev => ({ ...prev, ...preferencesData }));
    await finishSignup({ ...signupData, ...preferencesData });
  };

  const handleSkip = async () => {
    await finishSignup(signupData);
  };

  const finishSignup = async (data: any) => {
    setLoading(true);
    setLoadingMsg(t('ScreensLoginScreen.savingPreferences'));
    try {
      if (authUserId) {
        const table =
          data.role === 'brand' ? 'brand_profiles' : 'influencer_profiles';
        await supabase.functions.invoke('update-profile', {
          body: {
            userId: authUserId,
            table,
            categories: data.categories || [],
            services: data.services || [],
          },
        });
      }

      if (pendingSession) {
        setLoadingMsg(t('ScreensLoginScreen.settingUpSessionDots'));
        await supabase.auth.setSession({
          access_token: pendingSession.access_token,
          refresh_token: pendingSession.refresh_token,
        });
      }

      // reset (not navigate) — same reasoning as the sign-in path. Prevents
      // the categories/preferences screens from sitting in the back stack
      // after the user lands on home.
      (navigation as any).reset({
        index: 0,
        routes: [
          {name: data.role === 'brand' ? 'BrandHome' : 'InfluencerHome'},
        ],
      });
    } catch (err: any) {
      setError(err.message || t('ScreensLoginScreen.failedCompleteSignup'));
      setLoading(false);
    }
  };

  // ========================
  // RENDER
  // ========================

  // Splash while AuthContext is restoring a persisted session — and while we
  // already have a user but the reset() effect above hasn't fired yet. Keeps
  // the carousel from flashing for signed-in users on cold start.
  if (authLoading || authedUser) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: '#0F0F1A',
          alignItems: 'center',
          justifyContent: 'center',
        }}>
        <ActivityIndicator size="large" color="#E60076" />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-[#0F0F1A]">
      {/* Background Carousel */}
      <OnboardingCarousel
        onLoginClick={switchToSignIn}
        onSignUpClick={switchToSignUp}
      />


      {/* Overlay when auth is open. Non-interactive — the sheet only closes via
          the X button so a stray backdrop tap can't lose typed input or abort
          an in-flight OTP / sign-up. */}
      {flow !== 'onboarding' && (
        <View
          className="absolute inset-0 bg-[#ff92ca]/70"
          pointerEvents="auto"
        />
      )}

      {/* Auth Drawer — wrapped in KeyboardAvoidingView so the bottom sheet
          lifts above the iOS keyboard instead of sitting behind it. The
          inner ScrollView keeps content reachable when the keyboard plus
          the sheet would otherwise exceed the visible window. */}
      {flow !== 'onboarding' && (
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{position: 'absolute', left: 0, right: 0, bottom: 0}}>
          <View className="w-full bg-white rounded-t-[40px] overflow-hidden">
            {/* Loading Overlay */}
            {loading && <LoadingSpinner message={loadingMsg} />}

            {/* Header with close & drag indicator */}
            <View className="relative items-center px-8 pt-6 pb-2">
              <View className="w-12 h-1 bg-slate-200 rounded-full mb-4" />
              <Pressable
                onPress={closeAuth}
                className="absolute right-6 top-6 p-2 rounded-full"
                hitSlop={8}
              >
                <X size={24} color="#64748B" />
              </Pressable>
            </View>

            {/* Content */}
            <ScrollView
              ref={sheetScrollRef}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{paddingHorizontal: 32, paddingBottom: 48}}>
            {/* Invitation interrupt — shown when the link is bad/used or
                when the user signed up directly with an IG that has a
                pending invitation. Replaces the regular flow until
                resolved. */}
            {invitationChecking && (
              <View className="items-center justify-center py-12">
                <ActivityIndicator size="large" color="#E60076" />
                <Text className="mt-3 text-sm font-semibold text-slate-500">
                  {t('ScreensLoginScreen.checkingYourInvitation')}
                </Text>
              </View>
            )}
            {invitationBlock && !invitationChecking && (
              <InvitationInterrupt
                block={invitationBlock}
                onContinueSignUp={() => {
                  setInvitationBlock(null);
                  setFlow('signup');
                  setStep(1);
                }}
                onSwitchToSignIn={() => {
                  setInvitationBlock(null);
                  setFlow('signin');
                  setStep(1);
                }}
                onUseInvitation={(handle) => {
                  // Re-enter the invitation flow via route params reset.
                  setInvitationBlock(null);
                  (navigation as any).setParams({ invited: handle });
                }}
              />
            )}
            {!invitationChecking && !invitationBlock && (<>
            {/* ===== SIGN IN FLOW (phone-OTP, web parity) ===== */}
            {flow === 'signin' && (
              <>
                {step === 1 && (
                  <RoleSelection
                    onNext={handleSignInRoleSelected}
                    mode="signin"
                    onSwitchMode={switchToSignUp}
                  />
                )}
                {step === 2 && (
                  <SignInPhone
                    onNext={handleSignInSendOtp}
                    loading={loading}
                    error={error}
                    phone={phone}
                    setPhone={setPhone}
                    mode="signin"
                    role={signupData.role || 'influencer'}
                  />
                )}
                {step === 3 && reactivationPending && (
                  <ReactivatePrompt
                    role={reactivationPending.role}
                    phone={formatDisplayPhone(phone)}
                    loading={loading}
                    onConfirm={() =>
                      handleSignInVerifyOtp(reactivationPending.otpCode, true)
                    }
                    onCancel={() => {
                      setReactivationPending(null);
                      setOtp('');
                    }}
                  />
                )}
                {step === 3 && !reactivationPending && (
                  <VerifyOTP
                    onNext={handleSignInVerifyOtp}
                    onResend={() => handleResendOtp(phone)}
                    loading={loading}
                    error={error}
                    otp={otp}
                    setOtp={setOtp}
                    phoneNumber={formatDisplayPhone(phone)}
                  />
                )}
              </>
            )}

            {/* ===== SIGN UP FLOW ===== */}
            {flow === 'signup' && (
              <>
                {step === 1 && (
                  <RoleSelection
                    onNext={handleSignUpRoleSelected}
                    mode="signup"
                    onSwitchMode={switchToSignIn}
                  />
                )}
                {step === 2 && igMode === 'handle' && (
                  <InstagramHandleStep
                    onNext={handleSignUpInstagramConnect}
                    onConnectInstead={() => setIgMode('oauth')}
                    initialHandle={invitation?.instagramHandle || ''}
                  />
                )}
                {step === 2 && igMode === 'oauth' && (
                  <InstagramConnect
                    onNext={handleSignUpInstagramConnect}
                    mode="signup"
                    role={signupData.role || 'influencer'}
                    onUseHandleInstead={() => setIgMode('handle')}
                  />
                )}
                {step === 3 && signupData.role === 'brand' && (
                  <BrandSignUpForm
                    onSubmit={handleSignUpFormSubmit}
                    onSendOtp={sendOtp}
                    onResendOtp={sendOtp}
                    onVerifyOtp={verifyOtp}
                    loading={loading}
                    error={error}
                    initialPhone={
                      phone ? phone.replace(/\D/g, '').slice(-10) : ''
                    }
                    otpPreVerified={!!authUserId}
                    instagramProfile={instaProfile}
                    invitation={invitation}
                    sheetScrollRef={sheetScrollRef}
                  />
                )}
                {step === 3 && signupData.role !== 'brand' && (
                  <SignUpForm
                    onSubmit={handleSignUpFormSubmit}
                    onSendOtp={sendOtp}
                    onResendOtp={sendOtp}
                    onVerifyOtp={verifyOtp}
                    loading={loading}
                    error={error}
                    role={signupData.role || 'influencer'}
                    initialPhone={
                      phone ? phone.replace(/\D/g, '').slice(-10) : ''
                    }
                    otpPreVerified={!!authUserId}
                    instagramProfile={instaProfile}
                    initialName={signupData.name}
                    sheetScrollRef={sheetScrollRef}
                  />
                )}
                {step === 4 && (
                  <CategorySelection
                    onNext={handleCategorySelection}
                    onSkip={handleSkip}
                  />
                )}
                {step === 5 && (
                  <Preferences onNext={handlePreferences} onSkip={handleSkip} />
                )}
              </>
            )}
            </>)}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      )}

      {/* Always a way back to the marketplace, in every state of this screen
          — carousel or auth sheet. Signing in is a choice here, not a toll
          gate, which is the whole of guideline 5.1.1(v). Rendered last so it
          sits above the sheet's backdrop; hidden only when Login is the root
          screen (cold start with no session), where there is nothing behind
          it to go back to. */}
      {canDismiss && (
        <Pressable
          onPress={dismiss}
          accessibilityRole="button"
          accessibilityLabel={t('Login.keepBrowsing')}
          className="absolute flex-row items-center rounded-full px-4"
          style={{
            top: insets.top + 10,
            right: 16,
            height: 38,
            gap: 6,
            backgroundColor: 'rgba(0,0,0,0.35)',
          }}>
          <X size={15} color="#fff" />
          <Text className="text-white text-[12.5px] font-bold">
            {t('Login.keepBrowsing')}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

// Drawer screen shown when the invitation flow can't proceed:
//   - "use-link"  → user signed up directly with an IG that has a pending
//                   invitation; route them to the email link instead
//   - "claimed"   → invitation already used; bounce to sign-in
//   - "invalid"/"error" → link broken or service hiccup; let them sign
//                         up normally
// Shown when sign-in succeeds but the account is deactivated. Reactivation
// is an explicit gesture — the verifier refuses to do it as a side effect of
// signing in — so this asks, then replays the same OTP with reactivate:true.
function ReactivatePrompt({
  role,
  phone,
  loading,
  onConfirm,
  onCancel,
}: {
  role: 'brand' | 'influencer';
  phone: string;
  loading: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const label =
    role === 'brand'
      ? t('ScreensLoginScreen.reactivate.labelBrand')
      : t('ScreensLoginScreen.reactivate.label');

  return (
    <View style={{ paddingTop: 24 }}>
      <View style={{ alignItems: 'center', marginBottom: 16 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: '#FDF2F8',
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          <RefreshCw size={26} color="#E60076" />
        </View>
      </View>
      <View style={{ alignItems: 'center', marginBottom: 20 }}>
        <Text className="text-xl font-black text-slate-900 text-center">
          {t('ScreensLoginScreen.reactivate.title', { label })}
        </Text>
        <Text className="text-sm text-slate-500 text-center leading-5 mt-2">
          {t('ScreensLoginScreen.reactivate.body', { label, phone })}
        </Text>
      </View>

      <View style={{ gap: 12 }}>
        <Pressable
          disabled={loading}
          onPress={onConfirm}
          style={{
            borderRadius: 16,
            overflow: 'hidden',
            paddingVertical: 14,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: loading ? 0.6 : 1,
          }}>
          <LinearGradient
            colors={['#9810FA', '#E60076']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
          />
          <Text className="text-white text-sm font-black">
            {loading
              ? t('ScreensLoginScreen.reactivate.reactivating')
              : t('ScreensLoginScreen.reactivate.confirm')}
          </Text>
        </Pressable>
        <Pressable
          disabled={loading}
          onPress={onCancel}
          className="border border-slate-200 rounded-2xl py-3 items-center">
          <Text className="text-sm font-bold text-slate-600">
            {t('ScreensLoginScreen.reactivate.cancel')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function InvitationInterrupt({
  block,
  onContinueSignUp,
  onSwitchToSignIn,
  onUseInvitation,
}: {
  block: {
    kind: 'use-link' | 'claimed' | 'invalid' | 'error';
    title: string;
    message: string;
    inviteHandle?: string;
  };
  onContinueSignUp: () => void;
  onSwitchToSignIn: () => void;
  onUseInvitation: (handle: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={{ paddingTop: 24 }}>
      <View style={{ alignItems: 'center', marginBottom: 16 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: '#FDF2F8',
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          <Mail size={26} color="#E60076" />
        </View>
      </View>
      <View style={{ alignItems: 'center', marginBottom: 20 }}>
        <Text className="text-xl font-black text-slate-900 text-center">
          {block.title}
        </Text>
        <Text className="text-sm text-slate-500 text-center leading-5 mt-2">
          {block.message}
        </Text>
      </View>

      {block.kind === 'use-link' && (
        <Text className="text-[11px] text-slate-400 text-center leading-4 mb-4">
          {t('ScreensLoginScreen.cantFindEmail')}
        </Text>
      )}

      {block.kind === 'claimed' ? (
        <Pressable
          onPress={onSwitchToSignIn}
          style={{ borderRadius: 16, overflow: 'hidden', paddingVertical: 14, alignItems: 'center', justifyContent: 'center' }}>
          <LinearGradient
            colors={['#9810FA', '#E60076']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
          />
          <Text className="text-white text-sm font-black">{t('ScreensLoginScreen.signInInstead')}</Text>
        </Pressable>
      ) : block.kind === 'use-link' ? (
        <View style={{ gap: 12 }}>
          {!!block.inviteHandle && (
            <Pressable
              onPress={() => onUseInvitation(block.inviteHandle!)}
              style={{ borderRadius: 16, overflow: 'hidden', paddingVertical: 14, alignItems: 'center', justifyContent: 'center' }}>
              <LinearGradient
                colors={['#9810FA', '#E60076']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
              />
              <Text className="text-white text-sm font-black">
                {t('ScreensLoginScreen.continueWithInvitation')}
              </Text>
            </Pressable>
          )}
          <Pressable
            onPress={onContinueSignUp}
            className="border border-slate-200 rounded-2xl py-3 items-center">
            <Text className="text-sm font-bold text-slate-600">
              {t('ScreensLoginScreen.signUpDifferentInstagram')}
            </Text>
          </Pressable>
        </View>
      ) : (
        <Pressable
          onPress={onContinueSignUp}
          className="border border-slate-200 rounded-2xl py-3 items-center">
          <Text className="text-sm font-bold text-slate-600">
            Sign up with a different Instagram
          </Text>
        </Pressable>
      )}
    </View>
  );
}
