import { meetingOrigin } from '../lib/meeting-origin';
import { FORMAT_ACTIONS, MEETING_FORMATS, roomFormat, type FormatAction } from '../lib/meeting-formats';
import type { MeetingKind } from '../components/MeetingSetupDialog';
import type { CollaborationTab } from '../components/MeetingCollaboration';
import { getGuestHostToken } from '../lib/session-schedule';
import { nextNetworkProfile } from '../lib/network-policy';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { signaling } from '../lib/signaling';
import { isFatalJoinError, isRateLimitError, reconnectDelayMs, TERMINAL_CLOSE_CODES, type ReconnectMode } from '../lib/meeting-recovery';
import { media, ConsumerInfo, MultiCameraManager, type AdditionalCamera } from '../lib/media';
import { CameraCapture, watchCameraVisibility, watchCameraTrack, cameraAccessMessage } from '../lib/camera-capture';
import { watchMutedSpeech } from '../lib/muted-speech';
import { recordingManager, recordingRequest, MAX_RECORDING_BYTES, RECORDING_FINAL_CHUNK_HEADROOM } from '../lib/recording';
import { getToken } from '../lib/session';
import { useSession } from '../lib/use-session';
import { hasFeature, useEntitlements } from '../lib/entitlements';
import { deploymentLookMeta, useDeploymentLook } from '../lib/deployment-look';
import type { NoiseSuppressor } from '../lib/noise-suppression';
import '../styles/recordings.css';
import { playSound, unlockMeetingSounds } from '../lib/sounds';
import { haptic } from '../lib/haptics';
import { createMeetingComposite, type MeetingComposite } from '../lib/meeting-recorder';
import VideoGrid, { RemoteAudio, type ViewMode, type TilesPerPage } from '../components/VideoGrid';
import BackgroundEffects from '../components/BackgroundEffects';
import ReportProblem from '../components/ReportProblem';
import { useSpeaking } from '../lib/speaking';
import { BackgroundProcessor, savedEffect, saveEffect, effectLabel, type BackgroundEffect } from '../lib/virtual-background';
import '../styles/meeting-stage.css';
import TenantBrand from '../components/TenantBrand';
import { useMeetingBranding } from '../lib/branding';
import MeetingInformation from '../components/MeetingInformation';
import ControlBar from '../components/ControlBar';
import MeetingPictureInPicture, { type MeetingPictureInPictureHandle } from '../components/MeetingPictureInPicture';
import MeetingChat from '../components/MeetingChat';
import MeetingToast, { ConnectionNotice } from '../components/MeetingToast';
import MultiCameraPanel from '../components/MultiCameraPanel';
import ConnectionQualityPanel from '../components/ConnectionQualityPanel';
import type { ConnectionQualitySample } from '../lib/connection-quality';
import MeetingLiveStreaming from '../components/MeetingLiveStreaming';
import ParticipantsPanel from '../components/ParticipantsPanel';
import MeetingSessionReport from '../components/MeetingSessionReport';
import MeetingBreakouts from '../components/MeetingBreakouts';
import PrivateConversationPanel, { type ActivePrivateConversation, type PrivateConversationInvite } from '../components/PrivateConversationPanel';
import ReactionsOverlay, { MeetingReaction, REACTION_DURATION } from '../components/ReactionsOverlay';
import MeetingCaptions from '../components/MeetingCaptions';
import MeetingCollaboration from '../components/MeetingCollaboration';
import HostMeetingTools, { type RoomHostSettings } from '../components/HostMeetingTools';
import { WaitingAdmission, type WaitingMode } from '../components/WaitingRoom';
import { openMicrophone, startCameraWithFallback, microphoneMessage, deviceLabel } from '../lib/device-access';
import { CAPTION_VISIBILITY_KEY, readCaptionPreference, saveCaptionPreference } from '../lib/storage-consent';
import { initialMeetingLanguage, detectLanguage, setMeetingLanguage, clearSavedLanguage, LANGUAGE_EVENT, type MeetingLanguage } from '../lib/meeting-language';
import type { EncryptedChatEnvelope } from '../lib/e2ee-data';
import { E2EEManager, encodedTransformsSupported, type E2EEKeyBundle, type E2EEKeyEnvelope } from '../lib/e2ee';
import { e2eeDisableReasonLabel } from '../lib/meeting-security';
import { meetingSecurityCode } from '../lib/e2ee-safety';
import EncryptionBadge from '../components/EncryptionBadge';
import ShareScreenModal, { type ScreenShareSurface } from '../components/ShareScreenModal';
import InviteModal from '../components/InviteModal';
import '../styles/screen-share.css';

const MEETING_API = import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '';
const MEETING_VIDEO_QUALITY_KEY = 'qsvc:meeting-video-quality';

/**
 * TURN relays from the signaling service. Lets people on networks that block the SFU's media ports
 * (office firewalls, some mobile carriers) still send and hear audio. STUN is not needed to reach the SFU.
 */
async function loadTurnServers(): Promise<RTCIceServer[] | undefined> {
    try {
        const { iceServers } = await signaling.request('getIceServers') as { iceServers?: RTCIceServer[] };
        return (iceServers || []).filter(server => [server.urls].flat().some(url => /^turns?:/.test(String(url))));
    } catch { return undefined; }
}
const MAX_MEETING_TITLE_LENGTH = 52;

interface PeerData {
    peerId: string;
    displayName: string;
    audioTrack?: MediaStreamTrack;
    screenAudioTrack?: MediaStreamTrack;
    videoTrack?: MediaStreamTrack;
    screenVideoTrack?: MediaStreamTrack;
    cameraTracks?: Record<string, MediaStreamTrack>;
    siteLocation?: string;
    userId?: string | null;
    role?: string;
    isGuest?: boolean;
    isExternal?: boolean;
    audioMuted?: boolean;
    videoOff?: boolean;
    handRaised?: boolean;
    presenting?: boolean;
    onStage?: boolean;
}

interface ChatMessage {
    id: string;
    peerId: string;
    displayName: string;
    content: string;
    timestamp: string;
    encrypted?: EncryptedChatEnvelope;
}

type MediaKind = 'audio' | 'video';

/**
 * Open audio independently so a camera-off choice never acquires the camera.
 * Each device is time-limited and falls back to the system default, so a stuck or unplugged
 * external device can never hold up joining. Returns notices to show the person.
 */
async function openLocalMedia(micId: string | undefined, cameraId: string | undefined, camera: CameraCapture, stream: MediaStream, isActive: () => boolean, wantsCamera: () => boolean, wantsMic: () => boolean): Promise<{ micNotice?: string; cameraNotice?: string }> {
    const notices: { micNotice?: string; cameraNotice?: string } = {};
    let accepting = true, micDone = false, cameraDone = false;
    const micTask = (async () => {
        try {
            const { stream: audio, fellBack } = await openMicrophone(micId);
            if (!accepting || !isActive()) { audio.getTracks().forEach(track => track.stop()); return; }
            audio.getTracks().forEach(track => stream.addTrack(track));
            if (fellBack) notices.micNotice = `Your chosen microphone was not available. Using ${deviceLabel(audio.getAudioTracks()[0])}.`;
        } catch (error) {
            // Joining without a microphone is allowed; say why only if the person wanted to talk.
            if (wantsMic()) notices.micNotice = microphoneMessage(error);
        }
        finally { micDone = true; }
    })();
    const cameraTask = (async () => {
        if (!wantsCamera()) { cameraDone = true; return; }
        try {
            const { track, fellBack } = await startCameraWithFallback(constraints => camera.start(constraints), cameraId);
            if (track && accepting && isActive()) stream.addTrack(track); else track?.stop();
            if (track && fellBack) notices.cameraNotice = `Your chosen camera was not available. Using ${deviceLabel(track)}.`;
        } catch (error) {
            // The camera can be retried explicitly after joining.
            notices.cameraNotice = cameraAccessMessage(error);
        }
        finally { cameraDone = true; }
    })();
    // Mic and camera start together: an external camera warming up no longer delays the microphone.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([micTask, cameraTask]), new Promise<void>(resolve => { deadline = setTimeout(resolve, 5000); })]);
    clearTimeout(deadline); accepting = false;
    if (!micDone && wantsMic()) notices.micNotice = 'Microphone setup is taking longer. You can listen and chat; press the mic button to try again.';
    if (!cameraDone) notices.cameraNotice = 'Camera setup is taking longer. Join with audio and try your camera again when ready.';
    return notices;
}

/** Errors that mean "you may not join (yet)", as opposed to a network problem worth retrying. */
function joinPolicyGuidance(message: string) {
    if (/password/i.test(message)) return 'Check the meeting password and try again.';
    if (/locked/i.test(message)) return 'The meeting is locked. Ask the host if you can join.';
    if (/full/i.test(message)) return 'The meeting is full. Try again later or contact the host.';
    if (/cancelled|ended/i.test(message)) return 'This meeting has ended or been cancelled. Ask the host for a new link.';
    if (/sign in|session expired/i.test(message)) return 'Sign in to join this meeting.';
    if (/encryption/i.test(message)) return 'This meeting requires end-to-end encryption. Update your browser and try again.';
    if (/declined|denied|removed/i.test(message)) return 'Contact the host if you still need to join.';
    return 'Check your invitation or contact the host.';
}

/**
 * Keeps people in the meeting through network drops (Wi-Fi switch, laptop sleep, server restart,
 * temporary offline periods) like Google Meet: never permanently drops on transient connectivity loss.
 */
const PERMISSION_LABELS = {
    allowScreenShare: 'Screen sharing',
    allowFileShare: 'File sharing',
    allowChat: 'Send chat messages',
    allowMicrophone: 'Microphone',
    allowCamera: 'Camera',
    allowReactions: 'Reactions',
} as const;
type MeetingPermission = keyof typeof PERMISSION_LABELS;
const PERMISSION_KEYS = Object.keys(PERMISSION_LABELS) as MeetingPermission[];

export default function MeetingRoom() {
    const { meetingCode } = useParams<{ meetingCode: string }>();
    const [captionsOn, setCaptionsOn] = useState(() => readCaptionPreference(CAPTION_VISIBILITY_KEY) !== 'off');
    const [attempt, setAttempt] = useState(0);
    const [reconnectMode, setReconnectMode] = useState<ReconnectMode>('idle');
    const failures = useRef(0);
    const hasConnected = useRef(false);
    const pendingDrop = useRef(false);
    const rateLimitedRef = useRef(false);
    const retryTimer = useRef<ReturnType<typeof setTimeout>>();
    useEffect(() => () => clearTimeout(retryTimer.current), []);
    const carried = useRef<{ audioMuted?: boolean; videoOff?: boolean }>({});
    const retryNow = useCallback(() => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            setReconnectMode('offline');
            return;
        }
        clearTimeout(retryTimer.current);
        rateLimitedRef.current = false;
        setReconnectMode(pendingDrop.current || hasConnected.current ? 'reconnecting' : 'idle');
        setAttempt(value => value + 1);
    }, []);
    const markRateLimited = useCallback(() => { rateLimitedRef.current = true; }, []);
    useEffect(() => {
        const handleOffline = () => {
            if (pendingDrop.current) clearTimeout(retryTimer.current);
            setReconnectMode('offline');
        };
        const handleOnline = () => {
            failures.current = Math.min(failures.current, 1);
            rateLimitedRef.current = false;
            if (pendingDrop.current) {
                retryNow();
            } else {
                setReconnectMode('idle');
            }
        };
        const handleVisibility = () => {
            if (document.visibilityState === 'visible' && pendingDrop.current && navigator.onLine !== false) {
                failures.current = Math.min(failures.current, 1);
                retryNow();
            }
        };
        window.addEventListener('offline', handleOffline);
        window.addEventListener('online', handleOnline);
        document.addEventListener('visibilitychange', handleVisibility);
        return () => {
            window.removeEventListener('offline', handleOffline);
            window.removeEventListener('online', handleOnline);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [retryNow]);
    const reconnect = useCallback((current: { audioMuted: boolean; videoOff: boolean }) => {
        pendingDrop.current = true;
        failures.current++;
        carried.current = current;
        clearTimeout(retryTimer.current);
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            setReconnectMode('offline');
            return true;
        }
        setReconnectMode('reconnecting');
        const delay = reconnectDelayMs(failures.current, rateLimitedRef.current);
        rateLimitedRef.current = false;
        retryTimer.current = setTimeout(() => setAttempt(value => value + 1), delay);
        return true;
    }, []);
    const connectedOk = useCallback(() => {
        failures.current = 0;
        pendingDrop.current = false;
        rateLimitedRef.current = false;
        hasConnected.current = true;
        setReconnectMode('idle');
    }, []);
    return (
        <MeetingRoomSession
            key={`${meetingCode}-${attempt}`}
            attempt={attempt}
            reconnecting={hasConnected.current}
            reconnectMode={reconnectMode}
            carried={carried.current}
            onDropped={reconnect}
            onRetryNow={retryNow}
            onRateLimit={markRateLimited}
            onConnected={connectedOk}
            captionsOn={captionsOn}
            setCaptionsOn={setCaptionsOn}
        />
    );
}

type JoinFailure = { title: string; detail: string };

interface SessionProps {
    attempt: number;
    reconnecting: boolean;
    reconnectMode: ReconnectMode;
    carried: { audioMuted?: boolean; videoOff?: boolean };
    onDropped: (current: { audioMuted: boolean; videoOff: boolean }) => boolean;
    onRetryNow: () => void;
    onRateLimit: () => void;
    onConnected: () => void;
    captionsOn: boolean;
    setCaptionsOn: (on: boolean) => void;
}

function MeetingRoomSession({ attempt, reconnecting, reconnectMode, carried, onDropped, onRetryNow, onRateLimit, onConnected, captionsOn, setCaptionsOn }: SessionProps) {
    const { meetingCode } = useParams<{ meetingCode: string }>();
    const organisationBranding = useMeetingBranding(meetingCode);
    const location = useLocation();
    const navigate = useNavigate();
    const session = useSession();
    const signedIn = session.status === 'authenticated' && Boolean(getToken());
    const entitlements = useEntitlements();
    const deploymentLook = useDeploymentLook();
    const deploymentLookInfo = deploymentLookMeta(deploymentLook);
    const isPlatformAdmin = entitlements.isPlatformAdmin;
    const state = { ...((location.state as any) || {}), ...(reconnecting ? carried : {}) };
    const initialInviteToken = new URLSearchParams(location.search).get('invite') || '';
    const initialInviteAccess = (state as any)?.inviteAccess || new URLSearchParams(location.search).get('inviteAccess') || '';
    const initialGuestToken = (state as any)?.guestToken || new URLSearchParams(location.search).get('guest') || '';
    const [meetingInviteToken, setMeetingInviteToken] = useState(initialInviteToken);
    const [rosterToken, setRosterToken] = useState('');
    const [myIsExternal, setMyIsExternal] = useState(false);
    const [rosterRefreshTick, setRosterRefreshTick] = useState(0);
    const meetingPreviewPath = `/meeting/${meetingCode}/preview${meetingInviteToken ? `?invite=${encodeURIComponent(meetingInviteToken)}` : ''}`;
    const initialMeetingTitle = typeof state.title === 'string' ? state.title.trim() : '';
    const [meetingTitle, setMeetingTitle] = useState(initialMeetingTitle);
    useEffect(() => {
        const token = getToken();
        if (!meetingCode || initialMeetingTitle || !signedIn || !token) return;
        const controller = new AbortController();
        fetch(`${MEETING_API}/api/meetings/code/${encodeURIComponent(meetingCode)}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
            .then(response => response.ok ? response.json() : null)
            .then(meeting => {
                if (typeof meeting?.title === 'string' && meeting.title.trim()) setMeetingTitle(meeting.title.trim());
            })
            .catch(() => { /* The room remains usable if its title is unavailable. */ });
        return () => controller.abort();
    }, [meetingCode, initialMeetingTitle, signedIn]);
    const displayedMeetingTitle = meetingTitle.length > MAX_MEETING_TITLE_LENGTH
        ? `${meetingTitle.slice(0, MAX_MEETING_TITLE_LENGTH - 1).trimEnd()}…`
        : meetingTitle || 'Meeting';
    const meetingTitleLength = meetingTitle.length > 36 ? 'long' : meetingTitle.length > 20 ? 'medium' : 'short';
    const [clockNow, setClockNow] = useState(() => new Date());
    useEffect(() => {
        const timer = window.setInterval(() => setClockNow(new Date()), 15_000);
        return () => window.clearInterval(timer);
    }, []);

    const myPeerIdRef = useRef('');
    const e2eeRef = useRef<E2EEManager | null>(null);
    const requiredE2eeRef = useRef(true);
    const e2eeBundlesRef = useRef(new Map<string, E2EEKeyBundle>());
    const e2eeKeyHolderRef = useRef<string | null>(null);
    const lastHolderHandoverFrom = useRef<string | null>(null);
    const [e2eeActive, setE2EEActive] = useState(false);
    const [e2eeEnabled, setE2EEEnabled] = useState(false);
    const [e2eeIdentities, setE2EEIdentities] = useState(0);
    const [securityCode, setSecurityCode] = useState<string | null>(null);
    const bumpE2EEIdentities = useCallback(() => setE2EEIdentities(v => v + 1), []);
    const [myRole, setMyRole] = useState<string>('member');
    const [displayName] = useState(state.displayName || 'Guest');
    const [peers, setPeers] = useState<Map<string, PeerData>>(new Map());
    const [localStream, setLocalStream] = useState<MediaStream | null>(null);
    // Mic / camera: the pre-join choice is the starting state; every later change goes through applyMute().
    const canPublishRef = useRef(false);
    const [audioMuted, setAudioMuted] = useState<boolean>(!!state.audioMuted);
    const [videoOff, setVideoOff] = useState(true);
    const [cameraNotice, setCameraNotice] = useState('');
    const [additionalCameras, setAdditionalCameras] = useState<AdditionalCamera[]>([]);
    const multiCameraRef = useRef<MultiCameraManager | null>(null);
    if (!multiCameraRef.current) multiCameraRef.current = new MultiCameraManager(media, undefined, setAdditionalCameras);
    const [multiCameraOpen, setMultiCameraOpen] = useState(false);
    const [qualityOpen, setQualityOpen] = useState(false);
    const [audioOnly, setAudioOnly] = useState(false);
    const audioOnlyRef = useRef(false);
    const [qualityPreference, setQualityPreference] = useState<'auto' | 'high'>(() => {
        try { return localStorage.getItem(MEETING_VIDEO_QUALITY_KEY) === 'high' ? 'high' : 'auto'; }
        catch { return 'auto'; }
    });
    const qualityPreferenceRef = useRef(qualityPreference);
    const [networkProfile, setNetworkProfile] = useState<'good' | 'poor' | 'audio-only'>(qualityPreference === 'high' ? 'good' : 'poor');
    const [measuredPoorConnection, setMeasuredPoorConnection] = useState(false);
    const [weakAlertDismissedUntil, setWeakAlertDismissedUntil] = useState(0);
    const profileRef = useRef<'good' | 'poor' | 'audio-only'>(qualityPreference === 'high' ? 'good' : 'poor');
    const profileRevision = useRef(0);
    const qualityStreak = useRef({ good: 0, poor: 0 });
    const [mediaRecovery, setMediaRecovery] = useState<'recovering' | 'recovered' | 'failed' | null>(null);
    const recoveryTimerRef = useRef<number | undefined>();
    const dropSessionRef = useRef<(() => void) | null>(null);
    const [externalConference, setExternalConference] = useState<{ provider: string; status: 'connecting' | 'connected' | 'unknown' } | null>(null);
    const [liveStreaming, setLiveStreaming] = useState<{ active: boolean; provider: string; displayName?: string } | null>(null);
    const [serverSpeechActive, setServerSpeechActive] = useState(false);
    const getQualityStats = useCallback(() => media.getTransportStats(), []);
    const reportQualitySample = useCallback(async (sample: ConnectionQualitySample) => {
        const next = qualityPreferenceRef.current === 'high' && !audioOnlyRef.current
            ? 'good'
            : nextNetworkProfile(sample.status, profileRef.current, audioOnlyRef.current, qualityStreak.current);
        if (qualityStreak.current.poor >= 2) {
            setMeasuredPoorConnection(true);
        } else if (sample.status === 'good' || sample.status === 'fair') {
            setMeasuredPoorConnection(false);
        }
        if (next !== profileRef.current) {
            const revision = profileRevision.current;
            await media.setNetworkProfile(next, !audioOnlyRef.current);
            if (revision !== profileRevision.current) return;
            profileRef.current = next; setNetworkProfile(next);
        }
        await signaling.request('meetingDiagnosticsSample', sample);
    }, []);
    const recordingDestinationRef = useRef<'cloud' | 'local'>('cloud');
    const [screenSharing, setScreenSharing] = useState(false);
    const pictureInPictureRef = useRef<MeetingPictureInPictureHandle>(null);
    const [pictureInPictureOpen, setPictureInPictureOpen] = useState(false);
    const [screenShareReady, setScreenShareReady] = useState(false);
    const [screenPaused, setScreenPaused] = useState(false);
    const [shareScreenModalOpen, setShareScreenModalOpen] = useState(false);
    const [inviteModalOpen, setInviteModalOpen] = useState(false);
    const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
    const [isRecording, setIsRecording] = useState(false);
    const [screenShareRelayUnavailable, setScreenShareRelayUnavailable] = useState(false);
    const [roomRecording, setRoomRecording] = useState<{ peerId: string; displayName: string } | null>(null);
    const [recordingStatus, setRecordingStatus] = useState(recordingManager.pending ? 'A recording is waiting to save. Retry before leaving.' : '');
    const pendingRecording = useRef(recordingManager.pending);
    const finalizingRecording = useRef<Promise<boolean> | null>(null);
    const finishRecordingRef = useRef<() => Promise<boolean>>(async () => true);
    const [chatDraft, setChatDraft] = useState('');
    const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
    const [privateInvite, setPrivateInvite] = useState<PrivateConversationInvite | null>(null);
    const [privateConversation, setPrivateConversation] = useState<ActivePrivateConversation | null>(null);
    const [privateAudioTrack, setPrivateAudioTrack] = useState<MediaStreamTrack | null>(null);
    const [privateMicMuted, setPrivateMicMuted] = useState(false);
    const [focusPrivateAudio, setFocusPrivateAudio] = useState(false);
    const [chatOpen, setChatOpen] = useState(false);
    const [unreadChat, setUnreadChat] = useState(0);
    const [unreadPermissions, setUnreadPermissions] = useState<MeetingPermission[]>([]);
    useEffect(() => {
        const unlock = () => {
            unlockMeetingSounds();
            window.removeEventListener('pointerdown', unlock);
            window.removeEventListener('keydown', unlock);
        };
        window.addEventListener('pointerdown', unlock);
        window.addEventListener('keydown', unlock);
        return () => {
            window.removeEventListener('pointerdown', unlock);
            window.removeEventListener('keydown', unlock);
        };
    }, []);
    useEffect(() => {
        if (!chatOpen) return;
        const markRead = () => { if (!document.hidden) setUnreadChat(0); };
        markRead();
        document.addEventListener('visibilitychange', markRead);
        return () => document.removeEventListener('visibilitychange', markRead);
    }, [chatOpen]);
    const [incomingChatMessage, setIncomingChatMessage] = useState<ChatMessage | null>(null);
    const chatOpenRef = useRef(false);
    chatOpenRef.current = chatOpen;
    const [participantsOpen, setParticipantsOpen] = useState(false);
    const [activitiesOpen, setActivitiesOpen] = useState(false);
    const [broadcastSlot, setBroadcastSlot] = useState<HTMLDivElement | null>(null);
    const [hostToolsOpen, setHostToolsOpen] = useState(false);
    const [broadcastOpen, setBroadcastOpen] = useState(false);
    const [breakoutsOpen, setBreakoutsOpen] = useState(false);
    const [currentRoomId, setCurrentRoomId] = useState<string | null>(null);
    const [currentBreakoutName, setCurrentBreakoutName] = useState<string | null>(null);
    const [roomJoinEpoch, setRoomJoinEpoch] = useState(0);
    const retainedSocketJoin = useRef<any>(null);
    const [roomTransitioning, setRoomTransitioning] = useState(false);
    const roomTransitionBusy = useRef(false);
    const breakoutReturnPending = useRef(false);
    const e2eeDowngradePending = useRef(false);
    const reopenHostToolsAfterTransition = useRef(false);
    const reopenBroadcastAfterTransition = useRef(false);
    const moveToBreakoutRef = useRef<(roomId: string | null) => Promise<void>>(async () => {});
    const switchMediaAfterEncryptionOffRef = useRef<(reopenPanel?: 'host' | 'broadcast' | false) => Promise<void>>(async () => {});

    const [waitingAdmission, setWaitingAdmission] = useState<WaitingMode | null>(null);
    const waitingStatusRef = useRef<WaitingMode | null>(null);
    const [roomSettings, setRoomSettings] = useState<RoomHostSettings>({ locked: false, waitingRoomEnabled: true, muteOnEntry: false, allowScreenShare: true, allowFileShare: false, allowChat: true, allowMicrophone: true, allowCamera: true, allowReactions: true });
    const [joinFailure, setJoinFailure] = useState<JoinFailure | null>(null);
    const [restoring, setRestoring] = useState(reconnecting);
    const [knocks, setKnocks] = useState<Array<{ peerId: string; displayName: string; isExternal?: boolean }>>([]);
    const notifiedKnocks = useRef(new Set<string>());
    const pendingKnockAnswers = useRef(new Set<string>());
    const [leaveOpen, setLeaveOpen] = useState(false);
    const leaveDialog = useRef<HTMLDialogElement>(null);
    const [recordE2eeOpen, setRecordE2eeOpen] = useState(false);
    const [recordE2eeConsent, setRecordE2eeConsent] = useState(false);
    const [recordE2eeSwitching, setRecordE2eeSwitching] = useState(false);
    const [recordE2eeError, setRecordE2eeError] = useState('');
    const recordE2eeDialog = useRef<HTMLDialogElement>(null);
    const [isMeetingOwner, setIsMeetingOwner] = useState(false);
    useEffect(() => {
        const dialog = leaveDialog.current;
        if (!dialog) return;
        if (leaveOpen && !dialog.open) dialog.showModal();
        if (!leaveOpen && dialog.open) dialog.close();
    }, [leaveOpen]);
    useEffect(() => {
        const dialog = recordE2eeDialog.current;
        if (!dialog) return;
        if (recordE2eeOpen && !dialog.open) dialog.showModal();
        if (!recordE2eeOpen && dialog.open) dialog.close();
    }, [recordE2eeOpen]);
    const myRoleRef = useRef('member');
    myRoleRef.current = myRole;
    const isManagerNow = () => myRoleRef.current === 'host' || myRoleRef.current === 'co-host';
    const roomSettingsRef = useRef(roomSettings);
    roomSettingsRef.current = roomSettings;
    const [viewMode, setViewMode] = useState<ViewMode>(() => { try { const v = (sessionStorage.getItem('qsvc:view') ?? localStorage.getItem('qsvc:view')); return v === 'tiled' || v === 'spotlight' || v === 'sidebar' ? v : 'auto'; } catch { return 'auto'; } });
    const [tilesPerPage, setTilesPerPage] = useState<TilesPerPage>(() => { try { const v = Number((sessionStorage.getItem('qsvc:tiles') ?? localStorage.getItem('qsvc:tiles'))); return [4, 9, 16, 25, 49].includes(v) ? v as TilesPerPage : 'auto'; } catch { return 'auto'; } });
    const changeView = useCallback((view: ViewMode) => { setViewMode(view); try { sessionStorage.setItem('qsvc:view', view); } catch { /* convenience only */ } }, []);
    const changeTiles = useCallback((value: TilesPerPage) => { setTilesPerPage(value); try { sessionStorage.setItem('qsvc:tiles', String(value)); } catch { /* convenience only */ } }, []);
    const [pinnedId, setPinnedId] = useState<string | null>(null);
    const [spotlightId, setSpotlightId] = useState<string | null>(null);
    const [roomDevicesEnabled, setRoomDevicesEnabled] = useState(false);
    const [meetingKind, setMeetingKind] = useState<MeetingKind>('conference');
    const formatOpener = useRef<HTMLButtonElement | null>(null);
    const [tabRequest, setTabRequest] = useState<{ tab: CollaborationTab }>();
    const format = MEETING_FORMATS[meetingKind];
    const webinar = meetingKind === 'webinar' || meetingKind === 'town_hall';
    const [myOnStage, setMyOnStage] = useState(false);
    const [canPublish, setCanPublish] = useState(true);
    const [micTrackVersion, setMicTrackVersion] = useState(0);
    const [noiseMode, setNoiseMode] = useState<'off' | 'standard' | 'ai'>('standard');
    const [shareSpeech, setShareSpeech] = useState(() => readCaptionPreference(CAPTION_VISIBILITY_KEY) !== 'off');
    const [captionActivationSeq, setCaptionActivationSeq] = useState(0);
    const [reportOpen, setReportOpen] = useState(false);
    const [sessionReportOpen, setSessionReportOpen] = useState(false);
    const [effectsOpen, setEffectsOpen] = useState(false);
    const [effect, setEffect] = useState<BackgroundEffect>(savedEffect);
    const [effectStatus, setEffectStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const [effectError, setEffectError] = useState('');
    const [processedTrack, setProcessedTrack] = useState<MediaStreamTrack | null>(null);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const roomRef = useRef<HTMLDivElement>(null);
    const [connected, setConnected] = useState(false);
    const [captionStatusHost, setCaptionStatusHost] = useState<HTMLDivElement | null>(null);
    const [sharedTab, setSharedTab] = useState<CollaborationTab | null>(null);
    useEffect(() => {
        setSharedTab(null);
        if (!connected) return;
        let current = true;
        let received = false;
        const apply = ({ tab }: { tab: CollaborationTab | null }) => {
            setSharedTab(tab);
            if (tab) { setTabRequest({ tab }); setActivitiesOpen(true); }
            else setActivitiesOpen(false);
        };
        const off = signaling.on('sharedActivityChanged', state => { received = true; apply(state); });
        void signaling.request('getSharedActivity').then(state => {
            if (current && !received && state?.tab) apply(state);
        }).catch(() => {});
        return () => { current = false; off(); };
    }, [connected, meetingCode, roomJoinEpoch]);
    const [pageVisible, setPageVisible] = useState(!document.hidden);
    const [mutedSpeechNotice, setMutedSpeechNotice] = useState(false);
    const mutedSpeechTimer = useRef<number>();
    const [duration, setDuration] = useState(0);
    const [handRaised, setHandRaised] = useState(false);
    const [informationOpen, setInformationOpen] = useState(false);
    const [connectionLost, setConnectionLost] = useState(false);
    const [disconnectMessage, setDisconnectMessage] = useState('');
    const [notice, setNotice] = useState<string | null>(null);
    const [audioOutputId, setAudioOutputId] = useState('');
    const [audioOutputDevices, setAudioOutputDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
    const [reactions, setReactions] = useState<MeetingReaction[]>([]);
    const [reactionsOpen, setReactionsOpen] = useState(false);
    // Speaking language for voice-to-text: saved choice, else the user's location.
    const [speechLanguage, setSpeechLanguage] = useState<MeetingLanguage>(() => initialMeetingLanguage());
    const [translatedSpeaking, setTranslatedSpeaking] = useState(false);
    const getMyPeerId = useCallback(() => myPeerIdRef.current, []);
    /** Captions use the same microphone the meeting sends (noise-suppressed when that is on). */
    const getCaptionMicTrack = useCallback((): MediaStreamTrack | null => {
        const processed = processedAudioTrackRef.current;
        if (processed?.readyState === 'live') return processed;
        return localStreamRef.current?.getAudioTracks().find(track => track.readyState === 'live') || null;
    }, []);
    const [languageOpen, setLanguageOpen] = useState(false);

    // Refs mirror live state so async handlers and signaling callbacks never act on stale values.
    const audioMutedRef = useRef<boolean>(!!state.audioMuted);
    const privateConversationRef = useRef<ActivePrivateConversation | null>(null);
    const privateInviteRef = useRef<PrivateConversationInvite | null>(null);
    const privateMicMutedRef = useRef(false);
    const previousMeetingMicMutedRef = useRef<boolean | null>(null);
    const privateMicTrackRef = useRef<MediaStreamTrack | null>(null);
    const privateConsumerIdRef = useRef<string | null>(null);
    const videoOffRef = useRef<boolean>(!!state.videoOff || document.hidden);
    const localStreamRef = useRef<MediaStream | null>(null);
    const stopSpeechRecognition = useRef<() => void>(() => {});
    const handleTranslatedSpeaking = useCallback((speaking: boolean) => {
        if (speaking) stopSpeechRecognition.current();
        setTranslatedSpeaking(speaking);
    }, []);
    const cameraCapture = useRef(new CameraCapture());
    const sessionActive = useRef(false);
    const sessionRevision = useRef(0);
    const initializingRef = useRef(true);
    const screenStreamRef = useRef<MediaStream | null>(null);
    const pendingMediaRelayRef = useRef(new Set<'mic' | 'camera' | 'screen'>());
    const retryPendingMediaRef = useRef<() => void>(() => {});
    const retryingMediaRelayRef = useRef(false);
    const sharingRef = useRef(false);
    const recordingRef = useRef(false);
    const joinedRef = useRef(false);
    const busyRef = useRef<{ screen?: boolean; record?: boolean; camera?: boolean; mic?: boolean }>({});
    const lastChatSound = useRef(-Infinity);
    const seenChatMessages = useRef(new Set<string>());
    const peersRef = useRef<Map<string, PeerData>>(new Map());
    const handRaisedRef = useRef(false);
    const stopScreenShareRef = useRef<() => Promise<void>>(async () => {});
    const processedTrackRef = useRef<MediaStreamTrack | null>(null);
    const noiseModeRef = useRef<'off' | 'standard' | 'ai'>('standard');
    const noiseSuppressorRef = useRef<NoiseSuppressor | null>(null);
    const processedAudioTrackRef = useRef<MediaStreamTrack | null>(null);
    const processorRef = useRef<BackgroundProcessor | null>(null);
    const processorSourceRef = useRef<string>('');
    const videoAreaRef = useRef<HTMLDivElement>(null);
    const compositeRef = useRef<MeetingComposite | null>(null);
    privateConversationRef.current = privateConversation;
    privateInviteRef.current = privateInvite;
    privateMicMutedRef.current = privateMicMuted;
    useEffect(() => { peersRef.current = peers; }, [peers]);

    const dismissChatFlash = useCallback(() => setIncomingChatMessage(null), []);
    const dismissNotice = useCallback(() => setNotice(null), []);
    const dismissCameraNotice = useCallback(() => setCameraNotice(''), []);
    const dismissRecordingStatus = useCallback(() => setRecordingStatus(''), []);
    const showNotice = useCallback((text: string) => {
        setNotice(text);
    }, []);

    const audioOutputSupported = typeof HTMLAudioElement !== 'undefined'
        && typeof (HTMLAudioElement.prototype as HTMLAudioElement & { setSinkId?: unknown }).setSinkId === 'function';
    const audioOutputPickerSupported = audioOutputSupported && typeof navigator !== 'undefined'
        && typeof (navigator.mediaDevices as MediaDevices & { selectAudioOutput?: unknown } | undefined)?.selectAudioOutput === 'function';

    useEffect(() => {
        let active = true;
        const refreshOutputs = async () => {
            if (!navigator.mediaDevices?.enumerateDevices) return;
            try {
                const devices = await navigator.mediaDevices.enumerateDevices();
                if (!active) return;
                setAudioOutputDevices(devices.filter(device => device.kind === 'audiooutput').map((device, index) => ({
                    deviceId: device.deviceId,
                    label: device.label || `Audio device ${index + 1}`,
                })));
            } catch { /* Device discovery is optional; system audio remains available. */ }
        };
        void refreshOutputs();
        navigator.mediaDevices?.addEventListener?.('devicechange', refreshOutputs);
        return () => {
            active = false;
            navigator.mediaDevices?.removeEventListener?.('devicechange', refreshOutputs);
        };
    }, []);

    const chooseAudioOutput = useCallback(async () => {
        const devices = navigator.mediaDevices as MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
        if (!devices.selectAudioOutput) return;
        try {
            const selected = await devices.selectAudioOutput();
            setAudioOutputDevices(current => current.some(device => device.deviceId === selected.deviceId)
                ? current
                : [...current, { deviceId: selected.deviceId, label: selected.label || 'Selected audio device' }]);
            setAudioOutputId(selected.deviceId);
        } catch (error) {
            if ((error as DOMException)?.name !== 'NotAllowedError') showNotice('Could not open the audio device picker.');
        }
    }, [showNotice]);

    const reportAudioOutputError = useCallback(() => {
        showNotice('Could not switch audio output. Your system default is still available.');
    }, [showNotice]);

    function pushReaction(emoji: string, name: string, mine: boolean) {
        const reaction: MeetingReaction = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            emoji, displayName: name, mine,
            x: 12 + Math.random() * 76,
            drift: Math.round((Math.random() - 0.5) * 80),
        };
        // Keep the stage readable during bursts.
        setReactions((prev) => [...prev.slice(-23), reaction]);
        // Fallback cleanup (animations are off under reduced motion).
        window.setTimeout(() => setReactions((prev) => prev.filter((r) => r.id !== reaction.id)), REACTION_DURATION + 400);
    }

    /** Update one remote peer without dropping fields set elsewhere (tracks, flags, name). */
    const departedPeerIds = useRef(new Set<string>());
    const patchPeer = useCallback((peerId: string, patch: Partial<PeerData>) => {
        if (departedPeerIds.current.has(peerId)) return;
        setPeers((prev) => {
            const next = new Map(prev);
            const current = next.get(peerId) || { peerId, displayName: patch.displayName || 'Guest' };
            next.set(peerId, { ...current, ...patch });
            return next;
        });
    }, []);

    useEffect(() => {
        media.setRecoveryCallback(nextState => {
            window.clearTimeout(recoveryTimerRef.current);
            if (nextState === 'recovering') {
                // Suppress transient <2.5s ICE handoffs so the meeting isn't disturbed unnecessarily.
                recoveryTimerRef.current = window.setTimeout(() => setMediaRecovery('recovering'), 2500);
                return;
            }
            if (nextState === 'failed') {
                if (joinedRef.current && navigator.onLine !== false && dropSessionRef.current) {
                    setMediaRecovery('recovering');
                    recoveryTimerRef.current = window.setTimeout(() => {
                        if (joinedRef.current && dropSessionRef.current) dropSessionRef.current();
                        else setMediaRecovery('failed');
                    }, 500);
                    return;
                }
                setMediaRecovery('failed');
                return;
            }
            setMediaRecovery(null);
            if (nextState === 'recovered') retryPendingMediaRef.current();
        });
        return () => {
            window.clearTimeout(recoveryTimerRef.current);
            media.setRecoveryCallback(null);
        };
    }, []);
    useEffect(() => {
        if (!connected) return;
        let raf = 0;
        const update = () => {
            const videos = [...document.querySelectorAll<HTMLVideoElement>('.meeting-room video')];
            for (const peer of peersRef.current.values()) {
                const tracks = [peer.videoTrack, peer.screenVideoTrack, ...Object.values(peer.cameraTracks || {})].filter((track): track is MediaStreamTrack => Boolean(track));
                for (const track of tracks) {
                    const shown = videos.filter(video => (video.srcObject as MediaStream | null)?.getVideoTracks?.().includes(track));
                    let quality: 'high' | 'low' | 'paused' = 'paused';
                    if (!document.hidden) for (const video of shown) {
                        const box = video.getBoundingClientRect();
                        if (box.width && box.height && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth) {
                            quality = box.width >= 400 ? 'high' : quality === 'high' ? 'high' : 'low';
                        }
                    }
                    void media.setTrackConsumerQuality(track, quality).catch(() => {});
                }
            }
        };
        const scheduleUpdate = () => {
            if (raf) return;
            raf = requestAnimationFrame(() => { raf = 0; update(); });
        };
        update();
        const timer = window.setInterval(update, 2000);
        const stageEl = document.querySelector('.meeting-room');
        const observer = stageEl && typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleUpdate) : null;
        if (stageEl && observer) observer.observe(stageEl, { childList: true, subtree: true });
        window.addEventListener('resize', scheduleUpdate);
        document.addEventListener('visibilitychange', update);
        return () => {
            if (raf) cancelAnimationFrame(raf);
            clearInterval(timer);
            observer?.disconnect();
            window.removeEventListener('resize', scheduleUpdate);
            document.removeEventListener('visibilitychange', update);
        };
    }, [connected]);

    /**
     * The one place mic/camera state changes: local track, sent media (producer), the server, and the UI.
     * Keeps all four in step, so a choice made before joining carries into the meeting and later toggles work.
     */
    const applyMute = useCallback((kind: MediaKind, muted: boolean, announce = true) => {
        const stream = localStreamRef.current;
        if (kind === 'audio' && muted) stopSpeechRecognition.current();
        if (kind === 'video' && muted) { cameraCapture.current.stop(); pendingMediaRelayRef.current.delete('camera'); }
        if (kind === 'audio' && muted) pendingMediaRelayRef.current.delete('mic');
        stream?.getTracks().filter((t) => t.kind === kind).forEach((t) => { t.enabled = !muted; });
        // While sharing, the video producer carries the screen, so camera-off must not pause it.
        media.setPaused(kind, muted, kind === 'audio' ? 'mic' : 'camera');
        if (kind === 'audio') { audioMutedRef.current = muted; setAudioMuted(muted); }
        else { if (muted) void multiCameraRef.current?.stopAll().catch(() => {}); videoOffRef.current = muted; setVideoOff(muted); }
        if (announce && joinedRef.current) signaling.request('muteStateChanged', { kind, muted }).catch((error: Error) => {
            // The host turned this permission off: go back to muted and say why.
            if (!muted && /host has turned off/i.test(error?.message || '')) {
                stream?.getTracks().filter((t) => t.kind === kind).forEach((t) => { t.enabled = false; });
                media.setPaused(kind, true, kind === 'audio' ? 'mic' : 'camera');
                if (kind === 'audio') { audioMutedRef.current = true; setAudioMuted(true); }
                else { videoOffRef.current = true; setVideoOff(true); cameraCapture.current.stop(); }
                setNotice(`The host has turned off ${kind === 'audio' ? 'microphones' : 'cameras'} for participants.`);
            }
        });
    }, []);

    const publishAudioTrack = useCallback(async (rawTrack: MediaStreamTrack, mode = noiseModeRef.current) => {
        const revision = sessionRevision.current;
        const previousMode = noiseModeRef.current;
        const previousSuppressor = noiseSuppressorRef.current;
        const previousProcessedTrack = processedAudioTrackRef.current;
        let nextSuppressor: NoiseSuppressor | null = null;
        let nextProcessedTrack: MediaStreamTrack | null = null;
        let effectiveMode = mode;
        let outgoingTrack = rawTrack;
        if (mode === 'ai') {
            await rawTrack.applyConstraints({ noiseSuppression: false }).catch(() => {});
            try {
                const { NoiseSuppressor: NoiseSuppressorImpl } = await import('../lib/noise-suppression');
                nextSuppressor = new NoiseSuppressorImpl();
                const processed = await nextSuppressor.start(new MediaStream([rawTrack]));
                const filteredTrack = processed.getAudioTracks()[0];
                if (!filteredTrack) throw new Error('The AI noise filter did not produce an audio track.');
                nextProcessedTrack = filteredTrack;
                outgoingTrack = filteredTrack;
            } catch {
                nextSuppressor?.stop();
                nextSuppressor = null;
                await rawTrack.applyConstraints({ noiseSuppression: true }).catch(() => {});
                effectiveMode = 'standard';
                showNotice('AI noise suppression could not start. Using standard noise suppression.');
            }
        } else {
            await rawTrack.applyConstraints({ noiseSuppression: mode === 'standard' }).catch(() => {});
        }

        if (!sessionActive.current || revision !== sessionRevision.current || rawTrack.readyState !== 'live') {
            nextSuppressor?.stop();
            throw new Error('The meeting disconnected before your microphone settings could be applied.');
        }

        try {
            if (media.canSend) {
                if (media.hasProducer('audio', 'mic')) await media.replaceTrack('audio', outgoingTrack, 'mic');
                else await media.produce(outgoingTrack, { source: 'mic' });
            } else throw new Error('The meeting media connection is unavailable.');
            if (!sessionActive.current || revision !== sessionRevision.current) throw new Error('The meeting disconnected before your microphone settings could be applied.');
        } catch (error) {
            nextSuppressor?.stop();
            await rawTrack.applyConstraints({ noiseSuppression: previousMode === 'standard' }).catch(() => {});
            throw error;
        }

        if (previousSuppressor !== nextSuppressor) previousSuppressor?.stop();
        if (previousProcessedTrack !== nextProcessedTrack) previousProcessedTrack?.stop();
        noiseSuppressorRef.current = nextSuppressor;
        processedAudioTrackRef.current = nextProcessedTrack;
        setMicTrackVersion(v => v + 1);
        if (effectiveMode !== mode) { noiseModeRef.current = effectiveMode; setNoiseMode(effectiveMode); }
        media.setPaused('audio', audioMutedRef.current, 'mic');
        pendingMediaRelayRef.current.delete('mic');
        return effectiveMode;
    }, [showNotice]);

    const retryPendingMedia = useCallback(async () => {
        if (!sessionActive.current || !media.canSend || retryingMediaRelayRef.current) return;
        retryingMediaRelayRef.current = true;
        try {
            const pending = pendingMediaRelayRef.current;
            const audio = processedAudioTrackRef.current?.readyState === 'live'
                ? processedAudioTrackRef.current
                : localStreamRef.current?.getAudioTracks().find(track => track.readyState === 'live');
            if (pending.has('mic') && audioMutedRef.current) pending.delete('mic');
            else if (pending.has('mic') && audio) {
                try { await publishAudioTrack(audio); } catch { /* Keep the pending track for the next transport recovery. */ }
            }

            const camera = processedTrackRef.current?.readyState === 'live'
                ? processedTrackRef.current
                : localStreamRef.current?.getVideoTracks().find(track => track.readyState === 'live');
            if (pending.has('camera') && (videoOffRef.current || !canPublishRef.current || (!roomSettingsRef.current.allowCamera && !isManagerNow()))) {
                pending.delete('camera');
                if (!videoOffRef.current) applyMute('video', true);
            }
            else if (pending.has('camera') && camera) {
                try {
                    if (media.hasProducer('video', 'camera')) await media.replaceTrack('video', camera, 'camera');
                    else await media.produce(camera, { source: 'camera' });
                    media.setPaused('video', videoOffRef.current, 'camera');
                    pending.delete('camera');
                    setCameraNotice('');
                } catch { /* Keep the pending track for the next transport recovery. */ }
            }

            const screen = screenStreamRef.current?.getVideoTracks().find(track => track.readyState === 'live');
            if (pending.has('screen') && (!sharingRef.current || !screen || !canPublishRef.current || audioOnlyRef.current || (myRoleRef.current !== 'host' && !roomSettingsRef.current.allowScreenShare))) {
                pending.delete('screen');
                if (sharingRef.current) void stopScreenShareRef.current();
            }
            else if (pending.has('screen') && screen) {
                try {
                    if (!media.hasProducer('video', 'screen')) await media.produce(screen, { source: 'screen', type: 'screen' });
                    media.setPaused('video', screenPaused, 'screen');
                    media.setPaused('audio', screenPaused, 'screen');
                    pending.delete('screen');
                    setScreenShareRelayUnavailable(false);
                    setScreenShareReady(true);
                    if (joinedRef.current) signaling.request('muteStateChanged', { kind: 'screen', muted: true, presenting: true }).catch(() => {});
                } catch { /* Keep the local preview and retry after the next transport recovery. */ }
            }
        } finally { retryingMediaRelayRef.current = false; }
    }, [applyMute, publishAudioTrack, screenPaused]);
    retryPendingMediaRef.current = () => { void retryPendingMedia(); };

    const publishPrivateAudio = useCallback(async () => {
        const conversation = privateConversationRef.current;
        const rawTrack = localStreamRef.current?.getAudioTracks().find(track => track.readyState === 'live');
        if (!conversation || !rawTrack || !media.canSend) return false;
        const sourceTrack = processedAudioTrackRef.current?.readyState === 'live' ? processedAudioTrackRef.current : rawTrack;
        const track = sourceTrack.clone();
        track.enabled = !privateMicMutedRef.current;
        privateMicTrackRef.current?.stop();
        privateMicTrackRef.current = track;
        try {
            await media.closeProducerBySource('private-audio');
            await media.produce(track, { source: 'private-audio', type: 'private-audio', conversationId: conversation.conversationId });
            media.setPaused('audio', privateMicMutedRef.current, 'private-audio');
            return true;
        } catch (error) {
            track.stop();
            privateMicTrackRef.current = null;
            console.warn('[MeetingRoom] Private audio could not start:', error);
            return false;
        }
    }, []);

    const finishPrivateConversationLocally = useCallback((conversationId?: string) => {
        const current = privateConversationRef.current;
        const invite = privateInviteRef.current;
        if (conversationId && current?.conversationId && current.conversationId !== conversationId) return;
        if (conversationId && invite?.conversationId && invite.conversationId !== conversationId) return;
        if (current) {
            void media.closeProducerBySource('private-audio').catch(() => {});
            privateMicTrackRef.current?.stop();
            privateMicTrackRef.current = null;
            privateConsumerIdRef.current = null;
            setPrivateAudioTrack(null);
            const wasMuted = previousMeetingMicMutedRef.current;
            if (wasMuted !== null) {
                media.setPaused('audio', wasMuted, 'mic');
                localStreamRef.current?.getAudioTracks().forEach(track => { track.enabled = !wasMuted; });
                audioMutedRef.current = wasMuted;
                setAudioMuted(wasMuted);
                if (joinedRef.current) signaling.request('muteStateChanged', { kind: 'audio', muted: wasMuted }).catch(() => {});
            }
            previousMeetingMicMutedRef.current = null;
            privateMicMutedRef.current = false;
            setPrivateMicMuted(false);
            setFocusPrivateAudio(false);
            privateConversationRef.current = null;
            setPrivateConversation(null);
        }
        privateInviteRef.current = null;
        setPrivateInvite(null);
    }, []);

    const activatePrivateConversation = useCallback((details: any) => {
        const conversationId = String(details?.conversationId || '');
        if (!conversationId) return;
        const otherPeerId = String(details.peerId || '');
        const otherDisplayName = details.displayName || peersRef.current.get(otherPeerId)?.displayName || 'participant';
        const wasMuted = audioMutedRef.current;
        previousMeetingMicMutedRef.current = wasMuted;
        privateMicMutedRef.current = wasMuted;
        setPrivateMicMuted(wasMuted);
        // Pause the ordinary meeting producer; the separate producer is authorized to one peer only.
        media.setPaused('audio', true, 'mic');
        audioMutedRef.current = true;
        setAudioMuted(true);
        const active: ActivePrivateConversation = {
            conversationId,
            otherDisplayName,
            otherPeerId: otherPeerId || undefined,
            endsAt: details.expiresAt || null,
            durationMs: details.durationMs ?? null,
            otherMicrophoneMuted: !!details.peerMuted,
        };
        privateConversationRef.current = active;
        privateInviteRef.current = null;
        setPrivateConversation(active);
        setPrivateInvite(null);
        setFocusPrivateAudio(false);
        playSound('success');
        if (!wasMuted) void publishPrivateAudio().then(ok => { if (!ok) showNotice('The private conversation is connected, but your microphone could not be shared. Check microphone access and unmute the private mic to retry.'); });
        else showNotice(`Private conversation with ${otherDisplayName} started. Your meeting mic is muted; unmute the private mic when you’re ready to speak.`);
    }, [publishPrivateAudio, showNotice]);

    const requestPlanFeature = useCallback((feature: string) => {
        if (entitlements.isPlatformAdmin) return;
        if (entitlements.loading) { showNotice('Checking your plan…'); return; }
        const requiredPlan = entitlements.featureMinimumPlans[feature] || 'starter';
        window.dispatchEvent(new CustomEvent('qsvc:upgrade-required', { detail: { requiredPlan, feature, returnTo: `${location.pathname}${location.search}${location.hash}` } }));
    }, [entitlements.isPlatformAdmin, entitlements.loading, entitlements.featureMinimumPlans, location.hash, location.pathname, location.search, showNotice]);

    const changeNoiseMode = useCallback(async (mode: 'off' | 'standard' | 'ai') => {
        if (mode === 'ai') {
            if (!signedIn) { requestPlanFeature('ai_noise_suppression'); return; }
            if (!isPlatformAdmin && entitlements.loading) { showNotice('Checking your plan…'); return; }
            if (!hasFeature(entitlements, 'ai_noise_suppression')) { requestPlanFeature('ai_noise_suppression'); return; }
        }
        const track = localStreamRef.current?.getAudioTracks().find(candidate => candidate.readyState === 'live');
        if (!track) {
            noiseModeRef.current = mode;
            setNoiseMode(mode);
            return;
        }
        try {
            const appliedMode = await publishAudioTrack(track, mode);
            noiseModeRef.current = appliedMode;
            setNoiseMode(appliedMode);
        } catch {
            showNotice('Microphone noise settings could not be changed.');
            return;
        }
    }, [entitlements.features, entitlements.loading, isPlatformAdmin, publishAudioTrack, requestPlanFeature, showNotice, signedIn]);

    const stopLocalMedia = useCallback(() => {
        stopSpeechRecognition.current();
        noiseSuppressorRef.current?.stop();
        noiseSuppressorRef.current = null;
        processedAudioTrackRef.current = null;
        privateMicTrackRef.current?.stop();
        privateMicTrackRef.current = null;
        previousMeetingMicMutedRef.current = null;
        privateConversationRef.current = null;
        privateInviteRef.current = null;
        sessionActive.current = false;
        sessionRevision.current++;
        e2eeRef.current?.destroy();
        e2eeRef.current = null;
        e2eeBundlesRef.current.clear();
        e2eeKeyHolderRef.current = null;
        setE2EEEnabled(false);
        setSecurityCode(null);
        media.setE2EEManager(null);
        setE2EEActive(false);
        void multiCameraRef.current?.stopAll().catch(() => {});
        cameraCapture.current.stop();
        localStreamRef.current?.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
        screenStreamRef.current?.getTracks().forEach((t) => t.stop());
        screenStreamRef.current = null;
        sharingRef.current = false;
        pendingMediaRelayRef.current.clear();
    }, []);

    useEffect(() => {
        if (!connected) return;
        const timer = setInterval(() => setDuration((d) => d + 1), 1000);
        return () => clearInterval(timer);
    }, [connected]);

    useEffect(() => {
        let mounted = true;
        sessionActive.current = true;
        initializingRef.current = true;
        let recoveryStarted = false;
        const alive = () => mounted && sessionActive.current && !recoveryStarted;
        let receiveReady = false;
        const pendingProducers = new Map<string, string>();
        const consumingProducers = new Set<string>();
        const departedPeers = departedPeerIds.current;
        departedPeers.clear();
        setMediaRecovery(null);
        qualityStreak.current = { good: 0, poor: 0 };
        setMeasuredPoorConnection(false);
        setWeakAlertDismissedUntil(0);
        if (!audioOnlyRef.current) {
            profileRef.current = qualityPreferenceRef.current === 'high' ? 'good' : 'poor';
            setNetworkProfile(profileRef.current);
        }
        const consumerRoutes = new Map<string, { peerId: string; kind: MediaKind; source: string; track: MediaStreamTrack }>();
        const presenterUpdates = new Map<string, boolean>();
        let peerSnapshotReady = false;
        let rotateAfterDeparture: ((peerId: string) => void) | undefined;
        const consumeProducer = async (peerId: string, producerId: string) => {
            if (!peerId || !producerId || departedPeers.has(peerId) || (roomTransitionBusy.current && !initializingRef.current)) return;
            if (!receiveReady) { pendingProducers.set(producerId, peerId); return; }
            if (consumingProducers.has(producerId)) return;
            consumingProducers.add(producerId);
            try { await media.consume(peerId, producerId); }
            catch (err) { consumingProducers.delete(producerId); console.error('Failed to consume:', err); }
        };
        let settleAdmission: ((outcome: { result?: any; error?: string; cancelled?: boolean }) => void) | undefined;
        const dropped = () => {
            if (recoveryStarted || !mounted) return;
            recoveryStarted = true;
            settleAdmission?.({ cancelled: true });
            const current = { audioMuted: audioMutedRef.current, videoOff: videoOffRef.current };
            stopLocalMedia(); media.close(); signaling.disconnect();
            setConnected(false); setPeers(new Map()); setLocalStream(null); setVideoOff(true); setAudioMuted(true);
            if (onDropped(current)) setRestoring(reconnecting); else { setRestoring(false); setConnectionLost(true); }
        };
        dropSessionRef.current = dropped;
        const unsubscribe: Array<() => void> = [signaling.on('disconnected', ({ code }: { code?: number }) => {
            settleAdmission?.({ cancelled: true });
            if (!alive()) return;
            setWaitingAdmission(null);
            joinedRef.current = false;
            if (code === 4002) {
                recoveryStarted = true;
                void (async () => {
                    const saved = await finishRecordingRef.current();
                    stopLocalMedia(); media.close(); signaling.disconnect(); setConnected(false);
                    if (saved) navigate('/meeting-end', { replace: true, state: { meetingCode, inviteToken: initialInviteToken, reason: 'You rejoined this meeting from another tab or device.', left: true } });
                    else showNotice('You rejoined from another connection. Retry saving your recording before leaving.');
                })();
                return;
            }
            if (recordingRef.current) void finishRecordingRef.current();
            // Ended, removed or signed out: never reconnect automatically.
            if (typeof code === 'number' && TERMINAL_CLOSE_CODES.has(code)) {
                recoveryStarted = true;
                stopLocalMedia(); media.close(); signaling.disconnect();
                setConnected(false); setPeers(new Map()); setLocalStream(null); setVideoOff(true); setAudioMuted(true);
                setDisconnectMessage(code === 4000 ? 'The meeting has ended or was cancelled.'
                    : code === 4001 ? 'The host removed you from the meeting.'
                    : 'Your session ended. Sign in again before rejoining.');
                setConnectionLost(true);
                return;
            }
            dropped();
        })];
        // Subscribe before joinRoom so a screen producer cannot arrive in the setup-listener gap.
        unsubscribe.push(
            signaling.on('newPeer', ({ peerId, displayName: name, role, siteLocation, userId, isGuest, isExternal }: any) => {
                departedPeers.delete(peerId);
                notifiedKnocks.current.delete(peerId);
                patchPeer(peerId, { displayName: name, role, siteLocation, userId, isGuest: Boolean(isGuest), isExternal: Boolean(isExternal) });
                setKnocks(current => current.filter(k => k.peerId !== peerId));
            }),
            signaling.on('peerLeft', ({ peerId }: any) => {
                departedPeers.add(peerId);
                presenterUpdates.delete(peerId);
                for (const [producerId, owner] of pendingProducers) {
                    if (owner === peerId) { pendingProducers.delete(producerId); media.closeConsumerByProducer(producerId); }
                }
                for (const consumer of media.getConsumers()) {
                    if (consumer.peerId === peerId) media.closeConsumerByProducer(consumer.producerId);
                }
                notifiedKnocks.current.delete(peerId);
                if (e2eeBundlesRef.current.delete(peerId)) bumpE2EEIdentities();
                setKnocks(current => current.filter(k => k.peerId !== peerId));
                setPeers(prev => { const next = new Map(prev); next.delete(peerId); return next; });
                rotateAfterDeparture?.(peerId);
            }),
            signaling.on('waitingRoomUpdated', ({ peerId, departed }) => {
                if (!departed) return;
                notifiedKnocks.current.delete(peerId);
                setKnocks(current => current.filter(k => k.peerId !== peerId));
            }),
            signaling.on('newProducer', ({ peerId, producerId, appData }: any) => {
                if (appData?.type === 'screen' || appData?.source === 'screen') {
                    presenterUpdates.set(peerId, true);
                    if (peerSnapshotReady) patchPeer(peerId, { presenting: true });
                }
                void consumeProducer(peerId, producerId);
            }),
            signaling.on('breakoutRoomsUpdated', (value: { rooms?: Array<{ open: boolean }> }) => {
                if (value.rooms?.some(room => room.open)) showNotice('Breakout rooms are open. Choose Breakout rooms in More to join your room.');
            }),
            signaling.on('breakoutReturnRequired', () => {
                if (roomTransitionBusy.current) { breakoutReturnPending.current = true; return; }
                void moveToBreakoutRef.current(null).catch(error => showNotice(error instanceof Error ? error.message : 'Return to the main meeting from Breakout rooms.'));
            }),
            signaling.on('encryptionDisabled', (payload?: { by?: string; reason?: string }) => {
                playSound('notice');
                showNotice(`End-to-end encryption was turned off by ${payload?.by || 'the host'}${e2eeDisableReasonLabel(payload?.reason)}. Media remains encrypted in transit.`);
                if (roomTransitionBusy.current) { e2eeDowngradePending.current = true; return; }
                void switchMediaAfterEncryptionOffRef.current(false).catch(error => showNotice(error instanceof Error ? error.message : 'End-to-end encryption was turned off. Rejoin to refresh media.'));
            }),
            signaling.on('captionProcessorState', (payload: { participants?: Array<{ peerId: string }> }) => {
                setServerSpeechActive(Boolean(payload?.participants?.length));
            }),
            signaling.on('externalConferenceState', (value: { provider: string; status: 'connecting' | 'connected' | 'unknown' } | null) => setExternalConference(value)),
            signaling.on('liveStreamState', (value: { active: boolean; provider: string; displayName?: string }) => setLiveStreaming(value.active ? value : null)),
            signaling.on('lockStateChanged', ({ locked }: { locked: boolean }) => setRoomSettings(current => ({ ...current, locked }))),
            signaling.on('producerClosed', ({ producerId }: { producerId: string }) => {
                pendingProducers.delete(producerId);
                consumingProducers.delete(producerId);
                media.closeConsumerByProducer(producerId);
            }),
            signaling.on('privateConversationInvite', ({ conversationId, initiatorPeerId, displayName: from, durationMs }: any) => {
                if (!conversationId || privateConversationRef.current) return;
                setPrivateInvite({ conversationId, otherPeerId: initiatorPeerId, otherDisplayName: from || 'A host', direction: 'incoming', durationMs });
                playSound('notice');
            }),
            signaling.on('privateConversationState', ({ conversationId, status, targetPeerId, displayName: targetName, durationMs, peerId, muted }: any) => {
                if (status === 'invited' && conversationId) setPrivateInvite({ conversationId, otherPeerId: targetPeerId, otherDisplayName: targetName || 'participant', direction: 'outgoing', durationMs });
                if (status === 'active' && peerId && typeof muted === 'boolean') {
                    setPrivateConversation(current => {
                        if (!current || current.conversationId !== conversationId || current.otherPeerId !== peerId) return current;
                        const next = { ...current, otherMicrophoneMuted: muted };
                        privateConversationRef.current = next;
                        return next;
                    });
                }
            }),
            signaling.on('privateConversationStarted', (details: any) => activatePrivateConversation(details)),
            signaling.on('privateConversationEnded', ({ conversationId, reason }: any) => {
                const active = privateConversationRef.current?.conversationId === conversationId;
                const invited = privateInviteRef.current?.conversationId === conversationId;
                if (!active && !invited) return;
                finishPrivateConversationLocally(conversationId);
                if (active && reason && !['ended', 'cancelled', 'declined', 'participant-left', 'time-limit'].includes(reason)) showNotice('The private conversation ended.');
                else if (active && reason === 'time-limit') showNotice('Your private conversation time is up. Your meeting microphone is restored.');
                else if (active && reason === 'participant-left') showNotice('The private conversation ended because the other person left.');
            }),
            signaling.on('presenterChanged', ({ peerId, presenting }: any) => {
                if (peerId === myPeerIdRef.current) return;
                const isPresenting = !!presenting;
                presenterUpdates.set(peerId, isPresenting);
                if (peerSnapshotReady) patchPeer(peerId, isPresenting ? { presenting: true } : { presenting: false, screenVideoTrack: undefined });
                playSound(isPresenting ? 'success' : 'toggleOff');
            }),
        );
        async function init() {
            try {
                const stream = new MediaStream();
                localStreamRef.current = stream;
                if (!meetingCode) throw new Error('The meeting code is missing. Return to meetings and open the invite again.');
                const roomHandover = retainedSocketJoin.current;
                retainedSocketJoin.current = null;
                if (!roomHandover) await signaling.connect(meetingCode);
                if (!alive()) return;
                waitingStatusRef.current = null;
                const admission = new Promise<{ result?: any; error?: string; cancelled?: boolean }>(resolve => { settleAdmission = resolve; });
                const stopAdmitted = signaling.on('admitted', result => settleAdmission?.({ result }));
                const stopRejected = signaling.on('rejected', ({ reason }) => settleAdmission?.({ error: reason || 'The host declined your entry.' }));
                const stopWaitingStatus = signaling.on('waitingStatus', ({ status }) => {
                    if (!alive()) return;
                    const mode: WaitingMode = status === 'waitingForHost' ? 'host' : status === 'keptWaiting' ? 'seen' : 'knock';
                    waitingStatusRef.current = mode;
                    setWaitingAdmission(mode);
                });
                unsubscribe.push(stopAdmitted, stopRejected, stopWaitingStatus);
                const guestRejoinKey = `qsvc:guest-rejoin:${meetingCode}`;
                let guestRejoinToken: string | undefined;
                try { guestRejoinToken = sessionStorage.getItem(guestRejoinKey) || undefined; } catch { /* storage is optional */ }
                let joinResult = roomHandover || await signaling.request('joinRoom', {
                    meetingCode, displayName,
                    inviteToken: initialInviteToken || undefined,
                    inviteAccess: initialInviteAccess || undefined,
                    guestToken: initialGuestToken || undefined,
                    guestRejoinToken,
                    guestHostToken: getGuestHostToken(meetingCode),
                    supportsE2EE: encodedTransformsSupported(),
                });
                if (joinResult.status === 'waiting' || joinResult.status === 'waitingForHost' || joinResult.status === 'keptWaiting') {
                    if (alive()) {
                        setRestoring(false);
                        setWaitingAdmission(waitingStatusRef.current || (joinResult.status === 'waitingForHost' ? 'host' : joinResult.status === 'keptWaiting' ? 'seen' : 'knock'));
                    }
                    const outcome = await admission;
                    if (!alive() || outcome.cancelled) return;
                    setWaitingAdmission(null);
                    if (outcome.error) throw new Error(outcome.error);
                    joinResult = outcome.result;
                    playSound('notice');
                }
                stopAdmitted(); stopRejected(); stopWaitingStatus(); settleAdmission = undefined;
                if (!alive()) return;
                if (typeof joinResult.guestRejoinToken === 'string') {
                    try { sessionStorage.setItem(guestRejoinKey, joinResult.guestRejoinToken); } catch { /* storage is optional */ }
                }
                if (typeof joinResult.inviteToken === 'string') setMeetingInviteToken(joinResult.inviteToken);
                if (typeof joinResult.rosterToken === 'string') setRosterToken(joinResult.rosterToken);
                setMyIsExternal(joinResult.isExternal === true);
                myPeerIdRef.current = joinResult.peerId;
                requiredE2eeRef.current = joinResult.settings?.e2eeRequired !== false;
                setCurrentRoomId(joinResult.roomId || null);
                setIsMeetingOwner(joinResult.isOwner === true);
                setCurrentBreakoutName(joinResult.breakout?.name || null);
                if (joinResult.transitionError) showNotice(joinResult.transitionError);
                setLiveStreaming(joinResult.liveStream || null);
                setExternalConference(joinResult.externalConference || null);
                canPublishRef.current = joinResult.canPublish !== false;
                setCanPublish(joinResult.canPublish !== false);
                myRoleRef.current = joinResult.role || (joinResult.isGuest ? 'guest' : 'member');
                setMyRole(myRoleRef.current);
                setRoomRecording(joinResult.recording || null);
                setRoomSettings(current => ({ ...current, ...joinResult.settings }));
                setRoomDevicesEnabled(joinResult.polyBridgeEnabled === true && joinResult.sfuAvailable === true);
                setMeetingKind(roomFormat(joinResult.settings));
                setSpotlightId(joinResult.spotlightPeerId || null);
                joinedRef.current = true;
                if (joinResult.settings?.muteOnEntry && joinResult.role !== 'host' && !audioMutedRef.current) {
                    applyMute('audio', true, false);
                    showNotice('The host mutes participants on entry. Unmute when you are ready.');
                }

                /** Key holder: wrap the current group key for one participant (ML-KEM-1024 + ML-DSA-87). */
                const sendGroupKey = async (targetPeerId: string) => {
                    const manager = e2eeRef.current;
                    const bundle = e2eeBundlesRef.current.get(targetPeerId);
                    if (!manager?.isActive() || !bundle || targetPeerId === myPeerIdRef.current) return;
                    const envelope = await manager.wrapMeetingKeyForPeer(targetPeerId, bundle.kemPublicKey);
                    await signaling.request('distributeEpochKey', { targetPeerId, envelope });
                };
                /** Key holder: rotate the group key and send it to everyone still in the meeting. */
                let rotation: Promise<void> = Promise.resolve();
                const rotateAndDistribute = (reason: string) => {
                    rotation = rotation.then(async () => {
                        const manager = e2eeRef.current;
                        if (!manager || e2eeKeyHolderRef.current !== myPeerIdRef.current) return;
                        manager.rekey();
                        const targets = [...e2eeBundlesRef.current.keys()].filter(peerId => peerId !== myPeerIdRef.current);
                        await Promise.all(targets.map(peerId => sendGroupKey(peerId).catch(error => console.warn('[E2EE] Could not send key to', peerId, error))));
                        await signaling.request('e2eeRekey', {}).catch(() => undefined);
                        console.info(`[E2EE] Group key rotated (${reason})`);
                    }).catch(error => { console.error('[E2EE] Rekey failed:', error); showNotice('Your secure connection was interrupted. Please rejoin the meeting.'); });
                    return rotation;
                };
                rotateAfterDeparture = peerId => {
                    // Rotate the key when someone leaves, unless the new holder already rotated it.
                    if (e2eeKeyHolderRef.current === myPeerIdRef.current && e2eeRef.current?.isActive() && peerId !== lastHolderHandoverFrom.current) void rotateAndDistribute('participant left');
                    if (peerId === lastHolderHandoverFrom.current) lastHolderHandoverFrom.current = null;
                };
                // Listeners first, so nothing sent while we set up media is missed.
                unsubscribe.push(
                    signaling.on('recordingStateChanged', ({ recording }) => {
                        setRoomRecording(recording || null);
                        if (recordingRef.current && (!recording || recording.peerId !== myPeerIdRef.current)) void finishRecordingRef.current();
                    }),
                    signaling.on('settingsUpdated', ({ settings }) => {
                        const grants = PERMISSION_KEYS.filter(key => settings[key] === true && roomSettingsRef.current[key] !== true &&
                            (key === 'allowScreenShare' || key === 'allowFileShare' ? myRoleRef.current !== 'host' : !isManagerNow()));
                        if (grants.length) {
                            setUnreadPermissions(current => [...new Set([...current, ...grants])]);
                            playSound('notice');
                            showNotice('The host granted new permissions. Review them under More → Permissions.');
                        }
                        setRoomSettings(current => ({ ...current, ...settings }));
                        roomSettingsRef.current = { ...roomSettingsRef.current, ...settings };
                        if (settings.allowScreenShare === false && myRoleRef.current !== 'host' && sharingRef.current) { void stopScreenShareRef.current(); showNotice('Screen sharing was disabled by the host.'); }
                    }),
                    signaling.on('roleChanged', ({ peerId, role }) => {
                        if (peerId === myPeerIdRef.current) {
                            const before = myRoleRef.current;
                            myRoleRef.current = role;
                            setMyRole(role);
                            if (before === 'host' && role !== 'host' && !roomSettingsRef.current.allowScreenShare && sharingRef.current) void stopScreenShareRef.current();
                            if (role !== 'host' && role !== 'co-host') { setHostToolsOpen(false); setKnocks([]); notifiedKnocks.current.clear(); }
                            if (role !== before) showNotice(role === 'host' ? 'You are now the host.' : role === 'co-host' ? 'You are now a co-host. You can admit people and manage the meeting.' : 'You are no longer a co-host.');
                        } else patchPeer(peerId, { role });
                    }),
                    signaling.on('spotlightChanged', ({ peerId, by }: any) => {
                        setSpotlightId(peerId || null);
                        if (peerId && peerId === myPeerIdRef.current) showNotice(`${by || 'The host'} put you in the spotlight. Everyone sees you large.`);
                    }),
                    signaling.on('stopPresenting', ({ by }: any) => { if (sharingRef.current) { void stopScreenShareRef.current(); showNotice(`${by || 'The host'} stopped your presentation.`); } }),
                    signaling.on('stageChanged', ({ peerId, onStage, canPublish, by }: any) => {
                        if (peerId !== myPeerIdRef.current) { patchPeer(peerId, { onStage: !!onStage }); return; }
                        setMyOnStage(!!onStage);
                        canPublishRef.current = canPublish !== false;
                        setCanPublish(canPublish !== false);
                        playSound('notice');
                        if (onStage) showNotice(`${by || 'The host'} invited you on stage. Turn on your mic and camera when you’re ready.`);
                        else { if (sharingRef.current) void stopScreenShareRef.current(); showNotice('You’re back in the audience. Your mic and camera are off.'); }
                    }),
                    signaling.on('hostLeft', () => showNotice('The host left. The meeting continues; host controls return when the host or a co-host is back.')),
                    signaling.on('waitingRoomPeer', ({ peerId, displayName: name, isExternal }: any) => {
                        if (!isManagerNow()) return;
                        if (!notifiedKnocks.current.has(peerId)) {
                            notifiedKnocks.current.add(peerId);
                            haptic('notice');
                        }
                        setKnocks(current => current.some(k => k.peerId === peerId) ? current : [...current, { peerId, displayName: name || 'Guest', isExternal: Boolean(isExternal) }]);
                    }),
                    signaling.on('peerKicked', ({ peerId }: any) => setPeers((prev) => { const next = new Map(prev); next.delete(peerId); return next; })),
                    signaling.on('peerMuteChanged', ({ peerId, kind, muted }: any) => {
                        if (kind === 'audio') patchPeer(peerId, { audioMuted: !!muted });
                        if (kind === 'video') patchPeer(peerId, { videoOff: !!muted });
                    }),
                    signaling.on('handRaised', ({ peerId, raised, by }: any) => {
                        if (peerId === myPeerIdRef.current) {
                            if (!raised && handRaisedRef.current) { handRaisedRef.current = false; setHandRaised(false); if (by) showNotice(`${by} lowered your hand.`); }
                            return;
                        }
                        patchPeer(peerId, { handRaised: !!raised });
                    }),
                    signaling.on('forceMute', ({ kind, by, reason }: any) => {
                        const k: MediaKind = kind === 'video' ? 'video' : 'audio';
                        const wasOn = k === 'audio' ? !audioMutedRef.current : !videoOffRef.current;
                        applyMute(k, true);
                        if (reason === 'permission') { showNotice(`The host turned off ${k === 'audio' ? 'microphones' : 'cameras'} for participants.`); if (wasOn) playSound('notice'); return; }
                        playSound('notice');
                        showNotice(`${by || 'The host'} turned off your ${k === 'audio' ? 'microphone' : 'camera'}.`);
                    }),
                    signaling.on('kicked', async () => { const saved = await finishRecordingRef.current(); stopLocalMedia(); media.close(); signaling.disconnect(); setConnected(false); if (saved) navigate('/meeting-end', { replace: true, state: { meetingCode, reason: 'You were removed from the meeting.', left: true, canRejoin: false } }); else showNotice('Meeting ended. Retry saving your recording before leaving.'); }),
                    signaling.on('meetingEnded', async () => { joinedRef.current = false; const saved = await finishRecordingRef.current(); stopLocalMedia(); media.close(); signaling.disconnect(); setConnected(false); if (saved) navigate('/meeting-end', { replace: true, state: { meetingCode, reason: 'The meeting has ended.', left: false } }); else showNotice('Meeting ended. Retry saving your recording before leaving.'); }),
                    signaling.on('chatMessage', (msg: ChatMessage) => {
                        void (async () => {
                            if (!alive() || seenChatMessages.current.has(msg.id)) return;
                            let content: string;
                            if (joinResult.settings?.e2eeRequired !== false) {
                                if (!msg.encrypted) throw new Error('An unencrypted chat message was blocked.');
                                const manager = e2eeRef.current;
                                if (!manager) throw new Error('Secure chat is waiting for encryption setup.');
                                await manager.waitUntilActive();
                                const bundle = e2eeBundlesRef.current.get(msg.peerId);
                                if (!bundle) throw new Error('Secure chat sender identity is not ready.');
                                content = await manager.decryptChat(msg.encrypted, msg.peerId, bundle.signingPublicKey);
                                if (e2eeRef.current !== manager) return;
                            } else {
                                if (typeof msg.content !== 'string') return;
                                content = msg.content;
                            }
                            if (!alive()) return;
                            const message = { ...msg, content };
                            seenChatMessages.current.add(msg.id);
                            if (seenChatMessages.current.size > 200) seenChatMessages.current.delete(seenChatMessages.current.values().next().value!);
                            setChatMessages(prev => [...prev, message]);
                            if (msg.peerId !== myPeerIdRef.current) {
                                if (!chatOpenRef.current || document.hidden) setUnreadChat(count => count + 1);
                                if (!chatOpenRef.current) setIncomingChatMessage(message);
                                const now = performance.now();
                                if (now - lastChatSound.current >= 1500) { lastChatSound.current = now; playSound('notice'); }
                            }
                        })().catch(error => { if (alive()) showNotice(error instanceof Error ? error.message : 'A secure chat message could not be opened.'); });
                    }),
                    signaling.on('reaction', ({ peerId, displayName: name, emoji }: any) => {
                        // The server echoes reactions to the sender too; ours is already on screen.
                        if (!emoji || peerId === myPeerIdRef.current) return;
                        pushReaction(emoji, name || 'Guest', false);
                    }),
                    signaling.on('e2eeKeyExchange', (payload: any) => {
                        void (async () => {
                            const manager = e2eeRef.current;
                            if (!manager || typeof payload?.peerId !== 'string') return;
                            const bundle: E2EEKeyBundle = { peerId: payload.peerId, kemPublicKey: payload.kemPublicKey, signingPublicKey: payload.signingPublicKey, signature: payload.signature };
                            if (!await manager.verifyKeyBundle(bundle, payload.peerId)) { showNotice('A participant’s audio and video are unavailable because their secure connection could not be verified.'); return; }
                            e2eeBundlesRef.current.set(payload.peerId, bundle);
                            bumpE2EEIdentities();
                            if (typeof payload.keyHolderPeerId === 'string') e2eeKeyHolderRef.current = payload.keyHolderPeerId;
                            // The key holder sends the current group key to each newly registered participant.
                            if (e2eeKeyHolderRef.current === myPeerIdRef.current && manager.isActive() && payload.peerId !== myPeerIdRef.current) await sendGroupKey(payload.peerId);
                        })().catch(error => { console.error('[E2EE] Key exchange failed:', error); showNotice('End-to-end encryption setup failed for a participant. Their media stays blocked.'); });
                    }),
                    signaling.on('e2eeEpochKey', (payload: any) => {
                        void (async () => {
                            const manager = e2eeRef.current;
                            const holderPeerId = typeof payload?.keyHolderPeerId === 'string' ? payload.keyHolderPeerId : payload?.hostPeerId;
                            if (!manager || typeof holderPeerId !== 'string') return;
                            if (holderPeerId !== e2eeKeyHolderRef.current) throw new Error('The meeting key came from a participant who is not the key holder');
                            const holderBundle = e2eeBundlesRef.current.get(holderPeerId);
                            if (!holderBundle || payload.hostSigningPublicKey !== holderBundle.signingPublicKey) throw new Error('The key holder encryption identity is unknown or changed');
                            await manager.acceptMeetingKey(payload.envelope as E2EEKeyEnvelope, holderPeerId, holderBundle.signingPublicKey, myPeerIdRef.current);
                            setE2EEActive(true);
                            await signaling.request('e2eeKeyReceived', {}).catch(() => undefined);
                        })().catch(error => { console.error('[E2EE] Group key rejected:', error); showNotice('The secure connection could not be verified. Please rejoin the meeting.'); });
                    }),
                    signaling.on('e2eeKeyHolderChanged', (payload: any) => {
                        void (async () => {
                            const manager = e2eeRef.current;
                            if (!manager || typeof payload?.peerId !== 'string') return;
                            e2eeKeyHolderRef.current = payload.peerId;
                            lastHolderHandoverFrom.current = typeof payload.previousHolderPeerId === 'string' ? payload.previousHolderPeerId : null;
                            // The previous holder has left: never send it the rotated key.
                            if (lastHolderHandoverFrom.current && e2eeBundlesRef.current.delete(lastHolderHandoverFrom.current)) bumpE2EEIdentities();
                            if (payload.peerId !== myPeerIdRef.current) return;
                            // We now hold the meeting key: rotate (or create) it, then send it to everyone.
                            await rotateAndDistribute(payload.generate ? 'first key' : 'key holder left');
                            setE2EEActive(true);
                        })().catch(error => { console.error('[E2EE] Key holder handover failed:', error); showNotice('Your secure connection was interrupted. Please rejoin the meeting.'); });
                    }),
                );

                if (isManagerNow()) {
                    void signaling.request('getWaitingRoom').then(({ waitingPeers }) => {
                        if (!alive() || !isManagerNow()) return;
                        setKnocks(current => [...current.filter(knock => knock.peerId.startsWith('poly:')), ...waitingPeers]);
                    }).catch(() => { /* Live requests still arrive through waitingRoomPeer. */ });
                }

                const e2eeRequired = requiredE2eeRef.current;
                setE2EEActive(false);
                media.setE2EEManager(null);
                if (e2eeRequired) {
                    if (!encodedTransformsSupported()) throw new Error('This meeting uses end-to-end encrypted media. Use a current version of Chrome, Edge, Safari or Firefox.');
                    const e2eeManager = new E2EEManager(joinResult.roomId || meetingCode || '');
                    e2eeRef.current = e2eeManager;
                    media.setE2EEManager(e2eeManager);
                    e2eeKeyHolderRef.current = typeof joinResult.e2eeKeyHolderPeerId === 'string' ? joinResult.e2eeKeyHolderPeerId : null;
                    const localKeyBundle = await e2eeManager.init(myPeerIdRef.current);
                    if (!alive()) return;
                    e2eeBundlesRef.current.set(myPeerIdRef.current, localKeyBundle);
                    // Learn everyone's verified identities before registering, so the holder's key can be checked.
                    for (const peer of joinResult.existingPeers || []) {
                        if (!peer.e2eeKeyBundle || departedPeers.has(peer.peerId)) continue;
                        const bundle = peer.e2eeKeyBundle as E2EEKeyBundle;
                        if (!await e2eeManager.verifyKeyBundle(bundle, peer.peerId)) { showNotice(`${peer.displayName || 'A participant'} could not be verified. Their audio and video are unavailable.`); continue; }
                        if (!departedPeers.has(peer.peerId)) e2eeBundlesRef.current.set(peer.peerId, bundle);
                    }
                    setE2EEEnabled(true);
                    bumpE2EEIdentities();
                    const registration = await signaling.request('exchangeE2EEKeys', localKeyBundle);
                    if (!alive()) return;
                    e2eeKeyHolderRef.current = registration.keyHolderPeerId;
                    if (registration.generate) {
                        // First participant with encryption: create the meeting key and send it to anyone already registered.
                        e2eeManager.generateGroupKey();
                        setE2EEActive(true);
                        for (const peerId of e2eeBundlesRef.current.keys()) if (peerId !== myPeerIdRef.current) await sendGroupKey(peerId).catch(() => undefined);
                    }
                } else {
                    setE2EEEnabled(false);
                    showNotice('The organiser turned off end-to-end encryption for this meeting. Audio and video are still encrypted in transit.');
                }

                // People already in the room, with their mic / camera / hand state.
                for (const p of joinResult.existingPeers || []) {
                    patchPeer(p.peerId, { displayName: p.displayName, role: p.role, siteLocation: p.siteLocation, userId: p.userId, isGuest: Boolean(p.isGuest), isExternal: Boolean(p.isExternal), audioMuted: !!p.audioMuted, videoOff: !!p.videoOff, handRaised: !!p.handRaised, presenting: !!p.screenSharing, onStage: !!p.onStage });
                }
                peerSnapshotReady = true;
                for (const [peerId, presenting] of presenterUpdates) patchPeer(peerId, { presenting });

                // Capture starts only after admission, never while waiting for a host.
                const manager = joinResult.role === 'host' || joinResult.role === 'co-host';
                if (!manager && joinResult.settings?.allowMicrophone === false && !audioMutedRef.current) { audioMutedRef.current = true; setAudioMuted(true); showNotice('The host has turned off microphones for participants.'); }
                if (!manager && joinResult.settings?.allowCamera === false) videoOffRef.current = true;
                const opened = canPublishRef.current
                    ? await openLocalMedia(state.micId, state.cameraId, cameraCapture.current, stream, alive, () => alive() && !videoOffRef.current, () => !audioMutedRef.current)
                    : {};
                if (!alive()) { stream.getTracks().forEach(track => track.stop()); return; }
                const hasMic = stream.getAudioTracks().some(track => track.readyState === 'live');
                const hasCam = stream.getVideoTracks().some(track => track.readyState === 'live');
                setLocalStream(stream);
                if (opened.cameraNotice) setCameraNotice(opened.cameraNotice);
                if (!hasMic) { audioMutedRef.current = true; setAudioMuted(true); showNotice(!canPublishRef.current ? 'You are in the audience. The host can invite you to share on stage.' : opened.micNotice || 'No microphone available. You can still listen and chat.'); }
                else if (opened.micNotice) showNotice(opened.micNotice);
                if (!hasCam) videoOffRef.current = true;
                setVideoOff(videoOffRef.current);
                stream.getAudioTracks().forEach(track => { track.enabled = !audioMutedRef.current; watchMicrophone(track); });
                stream.getVideoTracks().forEach(track => { track.enabled = !videoOffRef.current; watchCamera(track); });

                // SFU-based media relay — only if SFU is available
                if (joinResult.routerRtpCapabilities && joinResult.sendTransport && joinResult.recvTransport) {
                    try {
                        media.setIceServers(await loadTurnServers());
                        if (!alive()) return;
                        await media.loadDevice(joinResult.routerRtpCapabilities);
                        if (!alive()) return;
                        await media.createSendTransport(joinResult.sendTransport);
                        if (!alive()) return;
                        await media.createRecvTransport(joinResult.recvTransport);
                        if (!alive()) return;
                        if (qualityPreferenceRef.current === 'high' && !audioOnlyRef.current) {
                            await media.setNetworkProfile('good');
                            profileRef.current = 'good';
                            setNetworkProfile('good');
                        }
                        media.setConsumerCallbacks(
                            (info: ConsumerInfo) => {
                                if (!alive() || departedPeers.has(info.peerId)) { media.closeConsumerByProducer(info.producerId); return; }
                                const source = String(info.appData?.source || info.appData?.type || '');
                                consumerRoutes.set(info.id, { peerId: info.peerId, kind: info.kind, source, track: info.track });
                                if (source === 'private-audio' && info.kind === 'audio') {
                                    privateConsumerIdRef.current = info.id;
                                    setPrivateAudioTrack(info.track);
                                } else if (info.kind === 'audio' && source === 'screen') {
                                    if (info.peerId !== myPeerIdRef.current) patchPeer(info.peerId, { screenAudioTrack: info.track });
                                } else if (info.kind === 'video' && (source === 'screen' || info.appData?.type === 'screen')) {
                                    if (info.peerId !== myPeerIdRef.current) patchPeer(info.peerId, { screenVideoTrack: info.track, presenting: true });
                                } else if (info.kind === 'video' && /^camera:[234]$/.test(source) && info.peerId !== myPeerIdRef.current) {
                                    setPeers(previous => { const next = new Map(previous); const peer = next.get(info.peerId) || { peerId: info.peerId, displayName: 'Participant' }; next.set(info.peerId, { ...peer, cameraTracks: { ...peer.cameraTracks, [source]: info.track } }); return next; });
                                } else if (info.peerId !== myPeerIdRef.current) {
                                    patchPeer(info.peerId, info.kind === 'audio' ? { audioTrack: info.track } : { videoTrack: info.track });
                                }
                            },
                            (consumerId: string) => {
                                const route = consumerRoutes.get(consumerId);
                                consumerRoutes.delete(consumerId);
                                if (!route) return;
                                if (route.source === 'private-audio') {
                                    if (privateConsumerIdRef.current === consumerId) { privateConsumerIdRef.current = null; setPrivateAudioTrack(null); }
                                } else if (/^camera:[234]$/.test(route.source)) {
                                    setPeers(previous => { const peer = previous.get(route.peerId); if (peer?.cameraTracks?.[route.source] !== route.track) return previous; const tracks = { ...peer.cameraTracks }; delete tracks[route.source]; const next = new Map(previous); next.set(route.peerId, { ...peer, cameraTracks: tracks }); return next; });
                                } else if (route.peerId !== myPeerIdRef.current) {
                                    const field = route.kind === 'video' ? route.source === 'screen' ? 'screenVideoTrack' : 'videoTrack' : route.source === 'screen' ? 'screenAudioTrack' : 'audioTrack';
                                    setPeers(previous => {
                                        const peer = previous.get(route.peerId);
                                        if (!peer || peer[field] !== route.track) return previous;
                                        const next = new Map(previous);
                                        next.set(route.peerId, { ...peer, [field]: undefined, ...(field === 'screenVideoTrack' ? { presenting: false } : {}) });
                                        return next;
                                    });
                                }
                            }
                        );
                        receiveReady = true;
                        const audioTrack = stream?.getAudioTracks()[0];
                        const videoTrack = stream?.getVideoTracks()[0];
                        if (audioTrack?.readyState === 'live') {
                            try { await media.produce(audioTrack, { source: 'mic' }); }
                            catch {
                                if (e2eeRef.current) { applyMute('audio', true); showNotice('Your microphone could not connect securely. You can still listen and chat.'); }
                                else if (!audioMutedRef.current) { pendingMediaRelayRef.current.add('mic'); showNotice('Your microphone is active here while the meeting connection restores. Other participants may not hear you yet.'); }
                            }
                        }
                        if (!alive()) return;
                        if (videoTrack?.readyState === 'live' && !videoOffRef.current) {
                            try { await media.produce(videoTrack, { source: 'camera' }); }
                            catch {
                                if (e2eeRef.current) { applyMute('video', true); setCameraNotice('Camera could not connect securely. Audio and chat remain available.'); }
                                else if (!videoOffRef.current) { pendingMediaRelayRef.current.add('camera'); setCameraNotice('Camera is visible here while the meeting connection restores. Other participants may not see it yet.'); }
                            }
                        }
                        if (!alive()) return;
                        // Fail closed: if this browser accepted the encryptor but routes media around it,
                        // stop publishing rather than risk sending unencrypted audio or video.
                        const encryptor = e2eeRef.current;
                        if (encryptor && (media.hasProducer('audio', 'mic') || media.hasProducer('video', 'camera'))) {
                            const watchdog = setTimeout(() => {
                                if (!alive() || e2eeRef.current !== encryptor || encryptor.getSenderFramesSeen() > 0) return;
                                void media.closeProducerBySource('mic'); void media.closeProducerBySource('camera');
                                showNotice('Your microphone and camera were turned off because end-to-end encryption was unavailable. Update your browser and try again.');
                            }, 8000);
                            unsubscribe.push(() => clearTimeout(watchdog));
                        }
                        // Producers start live; match them to the current (possibly muted) state.
                        media.setPaused('audio', audioMutedRef.current, 'mic');
                        media.setPaused('video', videoOffRef.current, 'camera');
                        const roomSnapshot = await signaling.request('getRoomInfo', {}).catch(() => null);
                        const peersForSync = new Map<string, any>((joinResult.existingPeers || []).map((peer: any) => [peer.peerId, peer]));
                        for (const participant of roomSnapshot?.participants || []) peersForSync.set(participant.peerId, participant);
                        for (const existingPeer of peersForSync.values()) {
                            if (existingPeer.peerId === myPeerIdRef.current) continue;
                            const presenting = presenterUpdates.has(existingPeer.peerId)
                                ? presenterUpdates.get(existingPeer.peerId)
                                : !!existingPeer.screenSharing;
                            patchPeer(existingPeer.peerId, { displayName: existingPeer.displayName, role: existingPeer.role, siteLocation: existingPeer.siteLocation, userId: existingPeer.userId, audioMuted: !!existingPeer.audioMuted, videoOff: !!existingPeer.videoOff, handRaised: !!existingPeer.handRaised, presenting, onStage: !!existingPeer.onStage });
                            for (const producer of existingPeer.producers || []) pendingProducers.set(producer.id, existingPeer.peerId);
                        }
                        for (const [producerId, producerPeerId] of pendingProducers) {
                            if (!alive()) return;
                            pendingProducers.delete(producerId);
                            void consumeProducer(producerPeerId, producerId);
                        }
                        if (joinResult.polyBridgeEnabled) {
                            let stopped = false;
                            let timer: ReturnType<typeof setTimeout>;
                            let knownPeers = new Set<string>();
                            const consumed = new Set<string>();
                            const syncPolyRoom = async () => {
                                try {
                                    const snapshot = await signaling.request('polySnapshot', {});
                                    if (stopped || !alive()) return;
                                    const currentPeers = new Set<string>();
                                    for (const member of snapshot.roster) {
                                        const id = `poly:${member.callId}`;
                                        currentPeers.add(id);
                                        patchPeer(id, { displayName: member.displayName, role: 'member', audioMuted: member.muted });
                                    }
                                    for (const producer of snapshot.producers) {
                                        currentPeers.add(producer.peerId);
                                        patchPeer(producer.peerId, { displayName: producer.displayName, role: 'member' });
                                        if (consumed.has(producer.producerId)) continue;
                                        try {
                                            await media.consume(producer.peerId, producer.producerId);
                                            consumed.add(producer.producerId);
                                        } catch { /* Retry on the next snapshot if the producer still exists. */ }
                                        if (stopped || !alive()) return;
                                    }
                                    const currentProducers = new Set(snapshot.producers.map((producer: { producerId: string }) => producer.producerId));
                                    for (const id of consumed) if (!currentProducers.has(id)) consumed.delete(id);
                                    const previousPeers = knownPeers;
                                    setPeers(previous => {
                                        const next = new Map(previous);
                                        for (const id of previousPeers) if (!currentPeers.has(id)) next.delete(id);
                                        return next;
                                    });
                                    knownPeers = currentPeers;
                                    setKnocks(current => [
                                        ...current.filter(knock => !knock.peerId.startsWith('poly:')),
                                        ...snapshot.lobby.map((entry: { callId: string; displayName: string }) => ({
                                            peerId: `poly:${entry.callId}`, displayName: entry.displayName,
                                        })),
                                    ]);
                                } catch { /* Keep the previous snapshot through temporary outages. */ }
                                finally { if (!stopped && alive()) timer = setTimeout(syncPolyRoom, 2000); }
                            };
                            unsubscribe.push(() => { stopped = true; clearTimeout(timer); });
                            void syncPolyRoom();
                        }
                    } catch (mediaErr) {
                        if (!alive()) return;
                        media.close();
                        if (roomHandover) throw mediaErr;
                        console.warn('[MeetingRoom] SFU media setup failed, continuing in signaling-only mode:', mediaErr);
                    }
                } else {
                    console.info('[MeetingRoom] SFU not available — running in signaling-only mode (chat, reactions, presence work; video relay disabled)');
                }

                if (!alive()) return;
                // Tell everyone our starting mic / camera state.
                signaling.request('muteStateChanged', { kind: 'audio', muted: audioMutedRef.current }).catch(() => { });
                signaling.request('muteStateChanged', { kind: 'video', muted: videoOffRef.current }).catch(() => { });
                setConnected(true);
                roomTransitionBusy.current = false;
                setRoomTransitioning(false);
                setRestoring(false);
                onConnected();
                if (breakoutReturnPending.current) {
                    breakoutReturnPending.current = false;
                    if (joinResult.breakout) window.setTimeout(() => { void moveToBreakoutRef.current(null).catch(error => showNotice(error instanceof Error ? error.message : 'Return to the main meeting from Breakout rooms.')); }, 0);
                }
                if (reopenHostToolsAfterTransition.current && joinResult.role === 'host') {
                    reopenHostToolsAfterTransition.current = false;
                    setHostToolsOpen(true);
                }
                if (reopenBroadcastAfterTransition.current && joinResult.role === 'host') {
                    reopenBroadcastAfterTransition.current = false;
                    setBroadcastOpen(true);
                }
                if (e2eeDowngradePending.current) {
                    e2eeDowngradePending.current = false;
                    if (joinResult.settings?.e2eeRequired) {
                        window.setTimeout(() => { void switchMediaAfterEncryptionOffRef.current(false).catch(error => showNotice(error instanceof Error ? error.message : 'End-to-end encryption was turned off. Rejoin to refresh media.')); }, 0);
                    }
                }
                if (reconnecting) showNotice('You are back in the meeting.');
            } catch (err) {
                roomTransitionBusy.current = false;
                setRoomTransitioning(false);
                console.error('Failed to join meeting:', err);
                if (alive()) {
                    setWaitingAdmission(null);
                    const message = err instanceof Error ? err.message : 'Could not join the meeting.';
                    if (isFatalJoinError(message)) {
                        stopLocalMedia(); media.close(); signaling.disconnect();
                        setLocalStream(null); setVideoOff(true); setAudioMuted(true); setRestoring(false);
                        setJoinFailure({ title: /declined|denied/i.test(message) ? 'You were not let in' : 'You can’t join this meeting right now', detail: joinPolicyGuidance(message) });
                    } else {
                        // Network, rate-limit, or server hiccup: keep retrying automatically like Google Meet.
                        if (isRateLimitError(message)) onRateLimit();
                        dropped();
                    }
                }
            } finally {
                if (alive()) initializingRef.current = false;
            }
        }
        init();
        return () => {
            mounted = false;
            dropSessionRef.current = null;
            settleAdmission?.({ cancelled: true });
            unsubscribe.forEach((off) => off());
            joinedRef.current = false;
            if (recordingRef.current) void finishRecordingRef.current();
            compositeRef.current?.stop();
            compositeRef.current = null;
            stopLocalMedia();
            media.close();
            if (!retainedSocketJoin.current) {
                signaling.notify('leaveRoom');
                signaling.disconnect();
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [meetingCode, roomJoinEpoch]);

    const prepareMediaTransition = useCallback(async () => {
        if (roomTransitionBusy.current || initializingRef.current || !joinedRef.current) throw new Error('Wait for your current room connection to finish.');
        if (liveStreaming?.active && myRoleRef.current === 'host') throw new Error('Stop broadcast output before moving rooms.');
        roomTransitionBusy.current = true;
        setRoomTransitioning(true);
        try {
            const wasRecording = recordingRef.current;
            if (!await finishRecordingRef.current()) throw new Error('Save your recording before continuing.');
            if (wasRecording) await signaling.request('setRecordingState', { recording: false });
            if (sharingRef.current) await stopScreenShareRef.current();
            await multiCameraRef.current?.stopAll();
            stopSpeechRecognition.current();
            const conversationId = privateConversationRef.current?.conversationId;
            if (conversationId) await signaling.request('endPrivateConversation', { conversationId });
            finishPrivateConversationLocally();
        } catch (error) {
            roomTransitionBusy.current = false; setRoomTransitioning(false);
            throw error;
        }
    }, [finishPrivateConversationLocally, liveStreaming]);

    const commitMediaHandover = useCallback((result: any, options?: { preserveChat?: boolean; reopenHostTools?: boolean; reopenBroadcast?: boolean }) => {
        // Reuse the admitted socket to rebuild SFU transports and key state in-place.
        retainedSocketJoin.current = result;
        reopenHostToolsAfterTransition.current = options?.reopenHostTools === true;
        reopenBroadcastAfterTransition.current = options?.reopenBroadcast === true;
        finishPrivateConversationLocally();
        setPrivateAudioTrack(null); setPrivateConversation(null); setPrivateInvite(null);
        setPeers(new Map());
        if (!options?.preserveChat) {
            setChatMessages([]); setChatDraft(''); setIncomingChatMessage(null); setUnreadChat(0);
        }
        setUnreadPermissions([]); setKnocks([]);
        notifiedKnocks.current.clear(); setReactions([]); setHandRaised(false);
        handRaisedRef.current = false;
        setScreenSharing(false); setScreenStream(null); setScreenPaused(false);
        setHostToolsOpen(false); setBroadcastOpen(false); setActivitiesOpen(false); setMultiCameraOpen(false); setPinnedId(null); setMyOnStage(false);
        setConnected(false); setLocalStream(null); setLiveStreaming(null);
        setRoomJoinEpoch(value => value + 1);
    }, [finishPrivateConversationLocally]);

    const moveToBreakout = useCallback(async (breakoutRoomId: string | null) => {
        await prepareMediaTransition();
        try {
            const result = await signaling.request('joinBreakoutRoom', { breakoutRoomId });
            commitMediaHandover(result);
        } catch (error) {
            roomTransitionBusy.current = false; setRoomTransitioning(false);
            throw error;
        }
    }, [commitMediaHandover, prepareMediaTransition]);
    moveToBreakoutRef.current = moveToBreakout;

    const switchMediaAfterEncryptionOff = useCallback(async (reopenPanel: 'host' | 'broadcast' | false = false) => {
        await prepareMediaTransition();
        try {
            const result = await signaling.request('rejoinMedia');
            if (result && typeof result.peerId === 'string') {
                commitMediaHandover(result, { preserveChat: true, reopenHostTools: reopenPanel === 'host', reopenBroadcast: reopenPanel === 'broadcast' });
                return;
            }
            requiredE2eeRef.current = false;
            e2eeRef.current?.destroy();
            e2eeRef.current = null;
            media.setE2EEManager(null);
            setE2EEActive(false);
            setE2EEEnabled(false);
            setSecurityCode(null);
            setRoomSettings(current => ({ ...current, e2eeRequired: false }));
            roomSettingsRef.current = { ...roomSettingsRef.current, e2eeRequired: false } as RoomHostSettings;
            roomTransitionBusy.current = false;
            setRoomTransitioning(false);
            if (reopenPanel === 'host' && myRoleRef.current === 'host') setHostToolsOpen(true);
            else if (reopenPanel === 'broadcast' && myRoleRef.current === 'host') setBroadcastOpen(true);
        } catch (error) {
            roomTransitionBusy.current = false; setRoomTransitioning(false);
            throw error;
        }
    }, [commitMediaHandover, prepareMediaTransition]);
    switchMediaAfterEncryptionOffRef.current = switchMediaAfterEncryptionOff;

    const disableE2EEWithReason = useCallback(async (reason: 'broadcast' | 'cloud-recording', reopenPanel: 'host' | 'broadcast' | false) => {
        if (myRoleRef.current !== 'host') throw new Error('Only the host can turn off end-to-end encryption.');
        if (roomTransitionBusy.current || initializingRef.current || !joinedRef.current) throw new Error('Wait for your current room connection to finish.');
        if (recordingRef.current) throw new Error('Stop the active recording before turning off end-to-end encryption.');
        await signaling.request('disableE2EE', { confirmed: true, reason });
        await switchMediaAfterEncryptionOff(reopenPanel);
    }, [switchMediaAfterEncryptionOff]);

    const disableE2EEToStream = useCallback(() => disableE2EEWithReason('broadcast', 'broadcast'), [disableE2EEWithReason]);
    const disableE2EEToRecord = useCallback(async () => {
        await disableE2EEWithReason('cloud-recording', false);
        showNotice('Standard encryption is now active. Choose Record to cloud storage to start recording.');
    }, [disableE2EEWithReason, showNotice]);

    /** An external mic unplugged or a headset switched off: move to the default mic instead of going silent. */
    const watchMicrophone = useCallback((track: MediaStreamTrack) => {
        track.addEventListener('ended', async () => {
            if (!sessionActive.current || !localStreamRef.current?.getAudioTracks().includes(track)) return;
            const wasOn = !audioMutedRef.current;
            const revision = sessionRevision.current;
            try {
                const { stream: replacement } = await openMicrophone(undefined, 6000);
                const next = replacement.getAudioTracks()[0];
                const current = localStreamRef.current;
                if (!next || !current || !sessionActive.current || revision !== sessionRevision.current) { replacement.getTracks().forEach(t => t.stop()); return; }
                current.removeTrack(track);
                current.addTrack(next);
                next.enabled = wasOn;
                watchMicrophone(next);
                setLocalStream(new MediaStream(current.getTracks()));
                let relayFailed = false, secureFailed = false;
                try { await publishAudioTrack(next); }
                catch {
                    if (e2eeRef.current) { secureFailed = true; applyMute('audio', true); }
                    else if (wasOn) { pendingMediaRelayRef.current.add('mic'); relayFailed = true; }
                }
                media.setPaused('audio', !wasOn || secureFailed, 'mic');
                showNotice(`Your microphone was disconnected. Switched to ${deviceLabel(next)}.${relayFailed ? ' The meeting connection is restoring; other participants may not hear you yet.' : ''}`);
            } catch {
                if (sessionActive.current) { applyMute('audio', true); showNotice('Your microphone was disconnected. Connect one and press the mic button.'); }
            }
        }, { once: true });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [applyMute, publishAudioTrack, showNotice]);

    const togglePrivateMicrophone = useCallback(async () => {
        const conversationId = privateConversationRef.current?.conversationId;
        if (!conversationId) return;
        const isSameConversation = () => privateConversationRef.current?.conversationId === conversationId;
        const nextMuted = !privateMicMutedRef.current;
        if (nextMuted) {
            privateMicMutedRef.current = true;
            setPrivateMicMuted(true);
            if (privateMicTrackRef.current) privateMicTrackRef.current.enabled = false;
            media.setPaused('audio', true, 'private-audio');
            try {
                await signaling.request('setPrivateConversationMuted', { conversationId, muted: true });
            } catch {
                if (isSameConversation()) {
                    privateMicMutedRef.current = false;
                    setPrivateMicMuted(false);
                    if (privateMicTrackRef.current) privateMicTrackRef.current.enabled = true;
                    media.setPaused('audio', false, 'private-audio');
                }
                showNotice('Your private microphone could not be muted. Try again.');
            }
            return;
        }

        if (!media.hasProducer('audio', 'private-audio')) {
            let source = localStreamRef.current?.getAudioTracks().find(track => track.readyState === 'live');
            if (!source) {
                if (initializingRef.current || busyRef.current.mic) { showNotice('Preparing your microphone. Try again in a moment.'); return; }
                busyRef.current.mic = true;
                try {
                    const acquired = (await openMicrophone(state.micId)).stream;
                    source = acquired.getAudioTracks()[0];
                    if (!source || !sessionActive.current || !isSameConversation()) { acquired.getTracks().forEach(track => track.stop()); return; }
                    const current = localStreamRef.current ?? new MediaStream();
                    current.getAudioTracks().forEach(old => { old.stop(); current.removeTrack(old); });
                    current.addTrack(source);
                    source.enabled = true;
                    localStreamRef.current = current;
                    watchMicrophone(source);
                    // Keep this track local as the source for the private producer. Do not
                    // publish it as a room microphone while this side conversation is active.
                    media.setPaused('audio', true, 'mic');
                    setLocalStream(new MediaStream(current.getTracks()));
                } catch (error) {
                    showNotice(microphoneMessage(error));
                    return;
                } finally { busyRef.current.mic = false; }
            }
            if (!isSameConversation()) return;
            try {
                privateMicMutedRef.current = false;
                setPrivateMicMuted(false);
                await signaling.request('setPrivateConversationMuted', { conversationId, muted: false });
                if (!isSameConversation()) return;
                const started = await publishPrivateAudio();
                if (!isSameConversation()) return;
                if (!started) throw new Error('Your private microphone could not start. Check browser microphone access and try again.');
            } catch {
                if (isSameConversation()) {
                    privateMicMutedRef.current = true;
                    setPrivateMicMuted(true);
                    if (privateMicTrackRef.current) privateMicTrackRef.current.enabled = false;
                    media.setPaused('audio', true, 'private-audio');
                    signaling.request('setPrivateConversationMuted', { conversationId, muted: true }).catch(() => {});
                }
                showNotice('Your private microphone could not be unmuted. Check microphone access and try again.');
            }
            return;
        }

        try {
            await signaling.request('setPrivateConversationMuted', { conversationId, muted: false });
            if (!isSameConversation()) return;
            privateMicMutedRef.current = false;
            setPrivateMicMuted(false);
            if (privateMicTrackRef.current) privateMicTrackRef.current.enabled = true;
            media.setPaused('audio', false, 'private-audio');
        } catch {
            showNotice('Your private microphone could not be unmuted.');
        }
    }, [publishPrivateAudio, showNotice, state.micId, watchMicrophone]);

    const handleToggleAudio = useCallback(async () => {
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return; }
        if (!canPublishRef.current) { showNotice('Only people on stage can share media.'); return; }
        if (!sessionActive.current) return;
        if (privateConversationRef.current) { await togglePrivateMicrophone(); return; }
        if (audioMutedRef.current && !roomSettingsRef.current.allowMicrophone && !isManagerNow()) { showNotice('The host has turned off microphones for participants. Raise your hand to ask to speak.'); return; }
        const current = localStreamRef.current ?? new MediaStream();
        const live = current.getAudioTracks().some(track => track.readyState === 'live');
        if (live) {
            const unmuting = audioMutedRef.current;
            applyMute('audio', !audioMutedRef.current);
            if (unmuting && !media.hasProducer('audio', 'mic')) {
                pendingMediaRelayRef.current.add('mic');
                retryPendingMediaRef.current();
            }
            return;
        }
        if (initializingRef.current) { showNotice('Preparing your microphone. Try again once the meeting connects.'); return; }
        if (busyRef.current.mic) return;
        busyRef.current.mic = true;
        const revision = sessionRevision.current;
        let acquired: MediaStream | null = null;
        try {
            acquired = (await openMicrophone(state.micId)).stream;
            if (!sessionActive.current || revision !== sessionRevision.current) { acquired.getTracks().forEach(t => t.stop()); return; }
            const track = acquired.getAudioTracks()[0];
            current.getAudioTracks().forEach(old => { old.stop(); current.removeTrack(old); });
            current.addTrack(track);
            localStreamRef.current = current;
            watchMicrophone(track);
            setLocalStream(new MediaStream(current.getTracks()));
            applyMute('audio', false);
            try { await publishAudioTrack(track); }
            catch {
                if (!sessionActive.current || revision !== sessionRevision.current) { track.stop(); return; }
                if (e2eeRef.current) {
                    applyMute('audio', true);
                    showNotice('Your microphone could not connect securely. It has been muted while you stay in the meeting.');
                } else {
                    pendingMediaRelayRef.current.add('mic');
                    showNotice('Your microphone is active here, but the meeting connection is restoring. Other participants may not hear you yet.');
                }
            }
        } catch (error) {
            if (!sessionActive.current || revision !== sessionRevision.current) acquired?.getTracks().forEach(t => t.stop());
            else showNotice(microphoneMessage(error));
        } finally { busyRef.current.mic = false; }
    }, [applyMute, publishAudioTrack, state.micId, showNotice, togglePrivateMicrophone, watchMicrophone]);

    useEffect(() => {
        window.clearTimeout(mutedSpeechTimer.current);
        setMutedSpeechNotice(false);
        const track = localStream?.getAudioTracks().find(t => t.readyState === 'live');
        if (!audioMuted || !pageVisible || !connected || !track || !sessionActive.current) return;
        const stop = watchMutedSpeech(track, () => {
            if (!sessionActive.current || !audioMutedRef.current || document.hidden) return;
            setMutedSpeechNotice(true);
            window.clearTimeout(mutedSpeechTimer.current);
            mutedSpeechTimer.current = window.setTimeout(() => setMutedSpeechNotice(false), 5000);
        });
        return () => { stop(); window.clearTimeout(mutedSpeechTimer.current); };
    }, [audioMuted, localStream, pageVisible, connected]);

    const watchCamera = useCallback((track: MediaStreamTrack) => {
        const unavailable = () => {
            if (!sessionActive.current || !localStreamRef.current?.getVideoTracks().includes(track)) return;
            applyMute('video', true);
            setCameraNotice('Camera stopped by your browser or device. Start it when you are ready.');
        };
        watchCameraTrack(track, unavailable, interrupted => {
            if (!sessionActive.current || !localStreamRef.current?.getVideoTracks().includes(track)) return;
            setCameraNotice(current => interrupted ? 'Camera temporarily interrupted. Waiting for your browser.' : current.startsWith('Camera temporarily interrupted.') ? '' : current);
        });
    }, [applyMute]);

    const handleToggleVideo = useCallback(async () => {
        if (audioOnlyRef.current) { showNotice('Turn off Audio-only in Connection quality before starting your camera.'); return; }
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return; }
        if (!canPublishRef.current) { showNotice('Only people on stage can share media.'); return; }
        if (!sessionActive.current) return;
        if (!videoOffRef.current) { applyMute('video', true); setCameraNotice(''); return; }
        if (document.hidden) { showNotice('Return to the meeting tab to start your camera.'); return; }
        if (!roomSettingsRef.current.allowCamera && !isManagerNow()) { showNotice('The host has turned off cameras for participants.'); return; }
        if (initializingRef.current) { showNotice('Preparing your camera. Try again once the meeting connects.'); return; }
        if (busyRef.current.camera) return;
        busyRef.current.camera = true;
        const revision = sessionRevision.current;
        try {
            const { track, fellBack } = await startCameraWithFallback(constraints => cameraCapture.current.start(constraints), state.cameraId);
            if (!track || !sessionActive.current || revision !== sessionRevision.current) { track?.stop(); return; }
            if (fellBack) showNotice(`Your chosen camera was not available. Using ${deviceLabel(track)}.`);
            const current = localStreamRef.current ?? new MediaStream();
            current.getVideoTracks().forEach(old => { old.stop(); current.removeTrack(old); });
            current.addTrack(track);
            localStreamRef.current = current;
            watchCamera(track);
            setLocalStream(new MediaStream(current.getTracks()));
            applyMute('video', false);
            let relayFailed = !media.canSend;
            if (media.canSend) {
                try {
                    if (media.hasProducer('video', 'camera')) await media.replaceTrack('video', track, 'camera');
                    else await media.produce(track, { source: 'camera' });
                } catch (error) {
                    console.warn('[MeetingRoom] Camera opened, but video relay failed:', error);
                    relayFailed = true;
                    if (e2eeRef.current) { applyMute('video', true); setCameraNotice('Camera could not connect securely. It has been turned off while you stay in the meeting.'); }
                }
            }
            if (!sessionActive.current || revision !== sessionRevision.current || document.hidden) { track.stop(); return; }
            if (track.readyState !== 'live') { await media.closeProducerBySource('camera').catch(() => {}); return; }
            media.setPaused('video', videoOffRef.current, 'camera');
            if (relayFailed) pendingMediaRelayRef.current.add('camera');
            else pendingMediaRelayRef.current.delete('camera');
            setCameraNotice(relayFailed ? 'Camera is on here, but the meeting connection is restoring. Other participants may not see it yet.' : track.muted ? 'Camera temporarily interrupted. Waiting for your browser.' : '');
        } catch (error) {
            if (!sessionActive.current || revision !== sessionRevision.current) return;
            console.warn('[MeetingRoom] Camera access failed:', error);
            applyMute('video', true);
            setCameraNotice(cameraAccessMessage(error));
        } finally { busyRef.current.camera = false; }
    }, [applyMute, state.cameraId, watchCamera, showNotice]);

    useEffect(() => {
        const onVisibility = () => setPageVisible(!document.hidden);
        document.addEventListener('visibilitychange', onVisibility);
        const stopWatchingVisibility = watchCameraVisibility(() => {
            applyMute('video', true);
            setCameraNotice('Camera off while you were away. Start it when you are ready.');
        });
        const onPageHide = (event: PageTransitionEvent) => {
            // A cached page can resume the meeting or use normal reconnect handling.
            if (event.persisted) return;
            signaling.notify('leaveRoom');
            stopLocalMedia();
            media.close();
            if (recordingRef.current) void finishRecordingRef.current();
            compositeRef.current?.stop();
            compositeRef.current = null;
            setIsRecording(false);
            joinedRef.current = false;
            signaling.disconnect();
            setConnected(false);
            setAudioMuted(true);
            audioMutedRef.current = true;
            setVideoOff(true);
            videoOffRef.current = true;
            setCameraNotice('You left this meeting. Rejoin to use your camera and microphone.');
        };
        window.addEventListener('pagehide', onPageHide);
        return () => {
            stopWatchingVisibility();
            document.removeEventListener('visibilitychange', onVisibility);
            window.removeEventListener('pagehide', onPageHide);
        };
    }, [applyMute, stopLocalMedia]);

    const stopScreenShare = useCallback(async () => {
        if (!sharingRef.current) return;
        sharingRef.current = false;
        screenStreamRef.current?.getTracks().forEach(t => t.stop());
        screenStreamRef.current = null;
        setScreenStream(null);
        setScreenSharing(false);
        setScreenShareReady(false);
        setScreenShareRelayUnavailable(false);
        pendingMediaRelayRef.current.delete('screen');
        setScreenPaused(false);
        playSound('toggleOff');
        // Tell viewers immediately; closing the SFU producer may wait for a network timeout.
        if (joinedRef.current) signaling.request('muteStateChanged', { kind: 'screen', muted: false, presenting: false }).catch(() => { });
        await media.closeProducerBySource('screen').catch(() => { });
    }, []);

    stopScreenShareRef.current = stopScreenShare;

    const togglePauseScreenShare = useCallback(() => {
        if (!sharingRef.current || !screenShareReady) return;
        const next = !screenPaused;
        setScreenPaused(next);
        media.setPaused('video', next, 'screen');
        media.setPaused('audio', next, 'screen');
        showNotice(next ? 'Screen sharing paused' : 'Screen sharing resumed');
    }, [screenPaused, screenShareReady, showNotice]);

    const startScreenShare = useCallback(async (surface?: ScreenShareSurface, shareSound = false) => {
        if (audioOnlyRef.current) { showNotice('Turn off Audio-only in Connection quality before sharing your screen.'); return; }
        if (!canPublishRef.current) { showNotice('Ask the host to invite you on stage before sharing.'); return; }
        if (myRoleRef.current !== 'host' && !roomSettingsRef.current.allowScreenShare) { showNotice('Only the host can share until they allow screen sharing.'); return; }
        if (!sessionActive.current || sharingRef.current || busyRef.current.screen) return;
        if (initializingRef.current || !joinedRef.current) { showNotice('Screen sharing is unavailable. Rejoin the meeting and try again.'); return; }
        busyRef.current.screen = true;
        const revision = sessionRevision.current;
        try {
            const videoConstraints: any = {
                width: { ideal: 1920, max: 2560 },
                height: { ideal: 1080, max: 1440 },
                frameRate: shareSound ? { ideal: 24, max: 30 } : { ideal: 15, max: 15 },
            };
            if (surface) {
                videoConstraints.displaySurface = surface;
            }
            const display = await navigator.mediaDevices.getDisplayMedia({
                video: videoConstraints,
                audio: shareSound,
                ...({ selfBrowserSurface: 'include', systemAudio: shareSound ? 'include' : 'exclude', surfaceSwitching: 'include' } as any),
            });
            if (!sessionActive.current || revision !== sessionRevision.current || !canPublishRef.current || audioOnlyRef.current || (myRoleRef.current !== 'host' && !roomSettingsRef.current.allowScreenShare)) { display.getTracks().forEach(t => t.stop()); return; }
            const screenTrack = display.getVideoTracks()[0];
            if (screenTrack && typeof screenTrack === 'object' && 'contentHint' in screenTrack) {
                try { (screenTrack as MediaStreamTrack & { contentHint: string }).contentHint = shareSound ? 'motion' : 'detail'; } catch { /* ignore read-only hint */ }
            }
            if (!screenTrack || screenTrack.readyState !== 'live') {
                display.getTracks().forEach(track => track.stop());
                showNotice('The selected screen source is no longer available. Choose a source to share again.');
                return;
            }
            // A temporary browser mute during a tab or window switch is not the end of capture.
            screenTrack.onended = () => {
                if (screenStreamRef.current !== display || !sharingRef.current) return;
                void stopScreenShare();
                showNotice('Screen sharing ended. Choose a screen, window, or tab to share again.');
            };
            screenStreamRef.current = display;
            sharingRef.current = true;
            setScreenStream(display);
            setScreenSharing(true);
            setScreenShareReady(false);
            setScreenShareRelayUnavailable(false);
            setScreenPaused(false);
            if (!media.canSend) {
                setScreenShareRelayUnavailable(true);
                pendingMediaRelayRef.current.add('screen');
                showNotice('Your screen preview is ready here. The meeting connection is restoring before others can see it.');
                return;
            }
            await media.produce(screenTrack, { source: 'screen', type: 'screen' });
            const sound = display.getAudioTracks()[0];
            if (shareSound && sound?.readyState === 'live' && screenTrack.readyState === 'live' && sharingRef.current && revision === sessionRevision.current) {
                try {
                    await media.produce(sound, { source: 'screen', type: 'screen' });
                } catch {
                    sound.stop();
                    if (sharingRef.current && revision === sessionRevision.current) showNotice('Your screen is sharing without sound. The meeting could not send the selected audio.');
                }
            }
            if (!sessionActive.current || revision !== sessionRevision.current || !canPublishRef.current || !sharingRef.current || (myRoleRef.current !== 'host' && !roomSettingsRef.current.allowScreenShare) || screenTrack.readyState !== 'live') {
                display.getTracks().forEach(t => t.stop());
                // Stop can run before produce registers the screen producer.
                if (sessionActive.current && revision === sessionRevision.current) await media.closeProducerBySource('screen').catch(() => { });
                return;
            }
            media.setPaused('video', false, 'screen'); // screen sharing is independent of camera state
            pendingMediaRelayRef.current.delete('screen');
            setScreenShareReady(true);
            playSound('success');
            if (joinedRef.current) signaling.request('muteStateChanged', { kind: 'screen', muted: true, presenting: true }).catch(() => { });
        } catch (err) {
            if (!sessionActive.current || revision !== sessionRevision.current) return;
            const { name, message } = err instanceof Error ? err : {};
            if (sharingRef.current && screenStreamRef.current && e2eeRef.current) {
                setScreenShareRelayUnavailable(true);
                pendingMediaRelayRef.current.add('screen');
                showNotice('Your screen preview is local while the secure meeting connection recovers.');
                return;
            }
            if (sharingRef.current && screenStreamRef.current && !/screen sharing is disabled by host|four screens are already being shared|only the webinar organiser can publish/i.test(message || '') && name !== 'NotReadableError' && name !== 'AbortError' && name !== 'NotAllowedError') {
                setScreenShareRelayUnavailable(true);
                pendingMediaRelayRef.current.add('screen');
                showNotice('Your screen preview is ready here, but the meeting connection could not share it yet. Stop and start sharing again when connected.');
                return;
            }
            if (sharingRef.current) await stopScreenShare();
            if (!sessionActive.current || revision !== sessionRevision.current) return;
            if (name === 'NotAllowedError') return;
            if (/screen sharing is disabled by host|four screens are already being shared|only the webinar organiser can publish/i.test(message || '')) {
                showNotice(message!);
            } else if (name === 'NotReadableError' || name === 'AbortError') {
                showNotice('Your browser could not capture that source. Check your system’s screen recording permission or choose another source.');
            } else {
                showNotice('Could not start screen sharing. Try another source or rejoin the meeting.');
            }
        } finally {
            busyRef.current.screen = false;
        }
    }, [stopScreenShare, showNotice]);

    const handleScreenShare = useCallback(() => {
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return; }
        if (sharingRef.current) { void stopScreenShare(); return; }
        setShareScreenModalOpen(true);
    }, [stopScreenShare, showNotice]);

    const savePendingRecording = useCallback(async () => {
        const pending = pendingRecording.current;
        if (!pending || busyRef.current.record) return !pending;
        busyRef.current.record = true;
        setRecordingStatus('Saving recording privately… Keep this tab open.');
        try {
            if (recordingDestinationRef.current === 'local') recordingManager.downloadLocally(pending.blob, `QS-VC-${pending.meetingCode}.${pending.format}`);
            else await recordingManager.uploadRecording(pending.meetingCode, pending.blob, pending.id);
            pendingRecording.current = null; recordingManager.pending = null;
            setRecordingStatus(recordingDestinationRef.current === 'local' ? 'Recording saved to your device.' : 'Recording saved to cloud storage.');
            return true;
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Saving failed.';
            setRecordingStatus(`${detail} Retry saving or download the unsaved copy before leaving.`);
            return false;
        } finally { busyRef.current.record = false; }
    }, []);

    const finishRecording = useCallback((): Promise<boolean> => {
        if (finalizingRecording.current) return finalizingRecording.current;
        if (!recordingRef.current) return Promise.resolve(!pendingRecording.current);
        recordingRef.current = false;
        busyRef.current.record = true;
        setIsRecording(false);
        setRecordingStatus('Finishing recording… Keep this tab open.');
        if (joinedRef.current) void signaling.request('setRecordingState', { recording: false }).catch(() => {});
        const task = (async () => {
            try {
                const result = await recordingManager.stopRecording();
                pendingRecording.current = { blob: result.blob, format: result.format, meetingCode: meetingCode || '', id: crypto.randomUUID() };
                recordingManager.pending = pendingRecording.current;
            } catch {
                setRecordingStatus('Recording could not be saved.');
                return false;
            } finally {
                compositeRef.current?.stop(); compositeRef.current = null;
                busyRef.current.record = false;
            }
            return savePendingRecording();
        })();
        finalizingRecording.current = task;
        void task.finally(() => { finalizingRecording.current = null; });
        return task;
    }, [savePendingRecording, meetingCode]);
    finishRecordingRef.current = finishRecording;

    const handleToggleRecording = useCallback(async (destination: 'cloud' | 'local' = 'cloud') => {
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return; }
        if (recordingRef.current) { await finishRecording(); return; }
        if (destination === 'cloud' && !isPlatformAdmin && entitlements.loading) { showNotice('Checking your plan…'); return; }
        if (destination === 'cloud' && !hasFeature(entitlements, 'cloud_recording')) {
            if (entitlements.status === 'trial_active') { showNotice('Recording becomes available when your paid plan starts.'); return; }
            window.dispatchEvent(new CustomEvent('qsvc:upgrade-required', { detail: { requiredPlan: entitlements.featureMinimumPlans.cloud_recording || 'basic', feature: 'cloud_recording', returnTo: `${location.pathname}${location.search}${location.hash}` } }));
            return;
        }
        if (busyRef.current.record || pendingRecording.current) { showNotice('Finish saving the previous recording first.'); return; }
        if (myRole !== 'host' || !getToken()) { showNotice('Sign in as the meeting host to record.'); return; }
        if (!connected || !meetingCode) return;
        if (destination === 'cloud' && requiredE2eeRef.current) {
            if (currentBreakoutName) {
                showNotice('Return to the main meeting to turn off end-to-end encryption, or choose Record on this device.');
                return;
            }
            setRecordE2eeConsent(false);
            setRecordE2eeError('');
            setRecordE2eeOpen(true);
            return;
        }
        const saveTo = destination;
        const saveNote = saveTo === 'local' ? 'The recording will download to this device.' : 'The recording will save to cloud storage if there is enough space.';
        if (!window.confirm(`Record this meeting? Everyone will see a recording indicator. ${saveNote} Recording stops near its size or storage limit. Keep this tab open until saving finishes.`)) return;
        busyRef.current.record = true;
        recordingDestinationRef.current = saveTo;
        let announced = false;
        try {
            let maxBytes = MAX_RECORDING_BYTES;
            if (saveTo === 'cloud') {
                const { remainingBytes } = await recordingRequest(`capacity/${encodeURIComponent(meetingCode)}`, { signal: AbortSignal.timeout(8000) });
                if (!Number.isSafeInteger(remainingBytes) || remainingBytes < 0) throw new Error('Cloud storage capacity could not be checked.');
                if (remainingBytes <= RECORDING_FINAL_CHUNK_HEADROOM) throw new Error('Cloud recording storage has too little space. Free up space in My recordings or choose Record on this device.');
                maxBytes = Math.min(maxBytes, remainingBytes);
                if (maxBytes < MAX_RECORDING_BYTES) showNotice('Cloud storage is nearly full. This recording will stop early to fit the available space.');
            }
            await signaling.request('setRecordingState', { recording: true });
            announced = true;
            if (!sessionActive.current || !joinedRef.current) throw new Error('The meeting has disconnected.');
            const composite = createMeetingComposite(() => videoAreaRef.current, () => [
                ...(privateConversationRef.current ? [] : localStreamRef.current?.getAudioTracks() || []),
                ...(screenStreamRef.current?.getAudioTracks() || []),
                ...Array.from(peersRef.current.values()).flatMap(peer => [peer.audioTrack, peer.screenAudioTrack].filter((track): track is MediaStreamTrack => !!track)),
            ], `QS-VC ${meetingCode}`);
            compositeRef.current = composite;
            await recordingManager.startRecording(composite.stream, () => {
                if (!recordingRef.current) return;
                if (maxBytes < MAX_RECORDING_BYTES) showNotice('Cloud recording reached the available space limit. Saving the captured portion.');
                void finishRecordingRef.current();
            }, maxBytes);
            recordingRef.current = true;
            setIsRecording(true);
            setRecordingStatus('');
        } catch (error) {
            compositeRef.current?.stop(); compositeRef.current = null;
            if (announced) void signaling.request('setRecordingState', { recording: false }).catch(() => {});
            showNotice(error instanceof Error ? error.message : 'Recording could not start. Try again.');
        } finally { busyRef.current.record = false; }
    }, [finishRecording, meetingCode, myRole, connected, showNotice, entitlements.loading, entitlements.status, entitlements.features, entitlements.featureMinimumPlans, isPlatformAdmin, location.hash, location.pathname, location.search]);

    useEffect(() => {
        const warn = (event: BeforeUnloadEvent) => {
            if (recordingRef.current || pendingRecording.current || busyRef.current.record) { event.preventDefault(); event.returnValue = ''; }
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, []);

    const handleRaiseHand = useCallback(() => {
        const next = !handRaisedRef.current;
        handRaisedRef.current = next;
        setHandRaised(next);
        // Server method is 'raiseHand' (was sent as 'handRaise' and never reached others).
        signaling.request('raiseHand', { raised: next }).catch(() => { });
    }, []);
    const handleSendReaction = useCallback((emoji: string) => {
        if (!roomSettingsRef.current.allowReactions && !isManagerNow()) { showNotice('The host has turned off reactions.'); return; }
        pushReaction(emoji, displayName, true);
        signaling.request('reaction', { emoji }).catch(() => { });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [displayName, showNotice]);
    const expireReaction = useCallback((id: string) => setReactions((prev) => prev.filter((r) => r.id !== id)), []);
    const focusMeetingControl = useCallback((panelId: string) => {
        const controls = roomRef.current?.querySelectorAll<HTMLButtonElement>(`[aria-controls="${panelId}"]`);
        const visibleTrigger = controls && Array.from(controls).find(button => button.getClientRects().length && !button.closest('.meeting-more-panel'));
        (visibleTrigger || roomRef.current?.querySelector<HTMLButtonElement>('[aria-controls="meeting-more-controls"]'))?.focus();
    }, []);
    const closeReactions = useCallback(() => {
        setReactionsOpen(false);
        focusMeetingControl('reaction-picker');
    }, [focusMeetingControl]);
    const closeLanguage = useCallback(() => {
        setLanguageOpen(false);
        focusMeetingControl('meeting-language-settings');
    }, [focusMeetingControl]);
    const chooseLanguage = useCallback((code: string) => {
        setMeetingLanguage(code);
        setSpeechLanguage({ code, source: 'saved' });
    }, []);
    const applyDetectedLanguage = useCallback(() => {
        clearSavedLanguage();
        const detected = detectLanguage();
        setSpeechLanguage(detected);
        window.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { code: detected.code } }));
    }, []);
    // Announce the starting language so a speech-to-text engine can pick it up.
    useEffect(() => {
        window.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { code: speechLanguage.code } }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const handleLeave = useCallback(async () => {
        if (busyRef.current.record) { showNotice('Wait until the recording finishes saving.'); return; }
        if (recordingRef.current && !await finishRecording()) return;
        if (pendingRecording.current) { showNotice('Retry saving, or open Recording actions to download or discard the unsaved copy.'); return; }
        stopLocalMedia();
        joinedRef.current = false;
        media.close();
        signaling.notify('leaveRoom');
        signaling.disconnect();
        // Replace the meeting entry so browser Back does not drop people straight back into the call.
        if (connected) navigate('/meeting-end', { replace: true, state: { meetingCode, inviteToken: meetingInviteToken, duration, participantCount: peersRef.current.size + 1, chatMessageCount: chatMessages.length, left: true } });
        else navigate('/app', { replace: true });
    }, [finishRecording, navigate, stopLocalMedia, showNotice, meetingCode, meetingInviteToken, connected, duration, chatMessages.length]);
    const handleSendChat = useCallback(async (content: string) => {
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return false; }
        if (!roomSettings.allowChat && myRole !== 'host' && myRole !== 'co-host') { showNotice('Chat is disabled by the host.'); return false; }
        try {
            if (requiredE2eeRef.current) {
                const manager = e2eeRef.current;
                if (!manager?.isActive()) throw new Error('Secure chat is waiting for the meeting key. Try again in a moment.');
                const encrypted = await manager.encryptChat(content);
                if (manager !== e2eeRef.current || roomTransitionBusy.current) throw new Error('The room changed. Send your message again.');
                await signaling.request('chatMessage', { encrypted });
            } else {
                if (!joinedRef.current || !connected) throw new Error('Wait for your room connection before sending chat.');
                await signaling.request('chatMessage', { content, type: 'text' });
            }
            return true;
        } catch (error) { showNotice(error instanceof Error ? error.message : 'Your message could not be sent.'); return false; }
    }, [roomSettings.allowChat, myRole, e2eeEnabled, connected, showNotice]);
    const closeChat = useCallback(() => {
        setChatOpen(false);
        focusMeetingControl('meeting-chat-panel');
    }, [focusMeetingControl]);

    const formatDuration = (s: number) => {
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const sec = s % 60;
        return h > 0
            ? `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
            : `${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
    };
    const localTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(clockNow);
    const localDate = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(clockNow);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time';
    const timeZoneLabel = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(clockNow).find(part => part.type === 'timeZoneName')?.value || timeZone;

    const answerKnock = useCallback(async (peerId: string, admit: boolean) => {
        const revision = sessionRevision.current;
        const requestKey = `${revision}:${peerId}`;
        if (pendingKnockAnswers.current.has(requestKey)) return;
        pendingKnockAnswers.current.add(requestKey);
        try {
            await signaling.request(admit ? 'admitPeer' : 'rejectPeer', { targetPeerId: peerId });
            if (revision !== sessionRevision.current) return;
            setKnocks(current => current.filter(knock => knock.peerId !== peerId));
            if (!admit) notifiedKnocks.current.delete(peerId);
        } catch {
            if (revision === sessionRevision.current) showNotice('That request could not be answered. Try again.');
        } finally {
            pendingKnockAnswers.current.delete(requestKey);
        }
    }, [showNotice]);
    const endForEveryone = useCallback(async () => {
        setLeaveOpen(false);
        try { await signaling.request('endMeeting', {}); }
        catch { if (joinedRef.current) showNotice('The meeting could not be ended. Try again.'); }
    }, [showNotice]);
    const requestLeave = useCallback(() => {
        if ((myRole === 'host' || myRole === 'co-host') && connected) { setLeaveOpen(true); return; }
        void handleLeave();
    }, [myRole, connected, handleLeave]);

    const privateConversationLimitMs = isPlatformAdmin ? null : entitlements.privateConversationLimitSeconds !== undefined
        ? (entitlements.privateConversationLimitSeconds === null ? null : entitlements.privateConversationLimitSeconds * 1000)
        : entitlements.plan === 'pro' || entitlements.plan === 'pro_trial' || (entitlements.plan === 'enterprise' && entitlements.status === 'enterprise_approved')
            ? null
            : entitlements.plan === 'starter' || (entitlements.plan === 'starter_trial' && entitlements.status === 'trial_active')
                ? 30 * 60 * 1000 : 2 * 60 * 1000;
    const privateConversationLimitLabel = privateConversationLimitMs === null ? 'Unlimited' : `${Math.ceil(privateConversationLimitMs / 60_000)} min`;

    const startPrivateConversation = useCallback(async (targetPeerId: string) => {
        if (roomTransitionBusy.current) { showNotice('Wait for the room change to finish.'); return; }
        if (!signedIn || (myRoleRef.current !== 'host' && myRoleRef.current !== 'co-host')) { showNotice('Only a signed-in host or co-host can start a private conversation.'); return; }
        if (privateConversationRef.current || privateInviteRef.current) { showNotice('Finish the current private conversation first.'); return; }
        try {
            const targetName = peersRef.current.get(targetPeerId)?.displayName || 'participant';
            const result = await signaling.request('startPrivateConversation', { targetPeerId });
            setPrivateInvite({ conversationId: result.conversationId, otherPeerId: targetPeerId, otherDisplayName: targetName, direction: 'outgoing', durationMs: result.durationMs ?? privateConversationLimitMs });
        } catch { showNotice('The invitation could not be sent.'); }
    }, [privateConversationLimitMs, showNotice, signedIn]);

    const acceptPrivateConversation = useCallback(async () => {
        const invite = privateInviteRef.current;
        if (!invite || invite.direction !== 'incoming') return;
        try { await signaling.request('acceptPrivateConversation', { conversationId: invite.conversationId }); }
        catch { showNotice('The private invitation is no longer available.'); finishPrivateConversationLocally(invite.conversationId); }
    }, [finishPrivateConversationLocally, showNotice]);

    const declinePrivateConversation = useCallback(async () => {
        const invite = privateInviteRef.current;
        if (!invite || invite.direction !== 'incoming') return;
        try { await signaling.request('declinePrivateConversation', { conversationId: invite.conversationId }); }
        catch { showNotice('The invitation could not be declined.'); }
        finishPrivateConversationLocally(invite.conversationId);
    }, [finishPrivateConversationLocally, showNotice]);

    const cancelPrivateConversationInvite = useCallback(async () => {
        const invite = privateInviteRef.current;
        if (!invite || invite.direction !== 'outgoing') return;
        try { await signaling.request('cancelPrivateConversation', { conversationId: invite.conversationId }); }
        catch { showNotice('The invitation could not be cancelled.'); }
        finishPrivateConversationLocally(invite.conversationId);
    }, [finishPrivateConversationLocally, showNotice]);

    const endPrivateConversation = useCallback(async () => {
        const active = privateConversationRef.current;
        if (!active) return;
        try { await signaling.request('endPrivateConversation', { conversationId: active.conversationId }); }
        catch { showNotice('The private conversation could not be ended.'); }
        finishPrivateConversationLocally(active.conversationId);
    }, [finishPrivateConversationLocally, showNotice]);

    const togglePrivateFocusAudio = useCallback(() => setFocusPrivateAudio(value => !value), []);

    // ── Background effects: process the live camera track and send the processed one. ──
    const effectKey = JSON.stringify({ ...effect, src: effect.kind === 'image' ? effect.src?.length : undefined });
    useEffect(() => {
        const raw = localStream?.getVideoTracks().find(track => track.readyState === 'live');
        const sendTrack = (track: MediaStreamTrack) => { if (media.canSend && media.hasProducer('video', 'camera')) void media.replaceTrack('video', track, 'camera').catch(() => {}); };
        if (effect.kind === 'none' || videoOff || !raw) {
            processorRef.current?.stop(); processorSourceRef.current = '';
            processedTrackRef.current = null; setProcessedTrack(null); setEffectStatus('idle');
            if (raw && !videoOff) sendTrack(raw);
            return;
        }
        const processor = processorRef.current ??= new BackgroundProcessor();
        if (processorSourceRef.current === raw.id && processedTrackRef.current?.readyState === 'live') { void processor.setEffect(effect); return; }
        let cancelled = false;
        setEffectStatus('loading'); setEffectError('');
        processorSourceRef.current = raw.id;
        processor.stop();
        processor.start(raw, effect).then(track => {
            if (cancelled || raw.readyState !== 'live') { return; }
            processedTrackRef.current = track; setProcessedTrack(track); setEffectStatus('ready');
            sendTrack(track);
        }).catch(() => {
            if (cancelled) return;
            processorSourceRef.current = ''; processedTrackRef.current = null; setProcessedTrack(null);
            setEffectStatus('error'); setEffectError('Background effects could not start. Your camera is still on.');
            sendTrack(raw);
        });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [localStream, videoOff, effectKey]);
    useEffect(() => () => { processorRef.current?.dispose(); processorRef.current = null; }, []);
    const chooseEffect = useCallback((next: BackgroundEffect) => { setEffect(next); saveEffect(next); }, []);
    const displayedLocalStream = useMemo(() => {
        if (!processedTrack || !localStream) return localStream;
        return new MediaStream([processedTrack, ...localStream.getAudioTracks()]);
    }, [processedTrack, localStream]);

    // Security code from everyone's ML-DSA-87 identity keys, recomputed as people join and leave.
    useEffect(() => {
        if (!e2eeEnabled) { setSecurityCode(null); return; }
        let cancelled = false;
        const identities = [...e2eeBundlesRef.current.values()].map(({ peerId, signingPublicKey }) => ({ peerId, signingPublicKey }));
        void meetingSecurityCode(currentRoomId || meetingCode || '', identities).then(code => { if (!cancelled) setSecurityCode(code); }).catch(() => undefined);
        return () => { cancelled = true; };
    }, [e2eeEnabled, e2eeIdentities, meetingCode, currentBreakoutName, currentRoomId]);

    const effectPreview = useMemo(() => processedTrack ? new MediaStream([processedTrack]) : localStream, [processedTrack, localStream]);

    const closePanels = useCallback(() => {
        formatOpener.current = null;
        setChatOpen(false);
        setParticipantsOpen(false);
        setActivitiesOpen(false);
        setHostToolsOpen(false);
        setBroadcastOpen(false);
        setEffectsOpen(false);
        setBreakoutsOpen(false);
        setLanguageOpen(false);
        setReactionsOpen(false);
        setInformationOpen(false);
    }, []);
    // ── Captions (CC button) ──
    const changeCaptionVisibility = useCallback((on: boolean) => {
        setCaptionsOn(on);
        saveCaptionPreference(CAPTION_VISIBILITY_KEY, on ? 'on' : 'off');
        setShareSpeech(on);
        if (on) setCaptionActivationSeq(value => value + 1);
    }, [setCaptionsOn]);
    const toggleCaptions = useCallback(() => changeCaptionVisibility(!captionsOn), [captionsOn, changeCaptionVisibility]);
    const openInformation = useCallback(() => {
        closePanels(); setInformationOpen(true);
    }, [closePanels]);

    useEffect(() => {
        if (!signedIn || (entitlements.loading && !isPlatformAdmin)) return;
        let feature = '';
        try {
            feature = sessionStorage.getItem('qsvc:intended-feature') || '';
            if (feature) sessionStorage.removeItem('qsvc:intended-feature');
        } catch { return; }
        if (!feature) return;
        if (!hasFeature(entitlements, feature)) { requestPlanFeature(feature); return; }
        if (feature === 'ai_noise_suppression') void changeNoiseMode('ai');
        else if (feature === 'ai_captions') toggleCaptions();
        else if (feature === 'background_effects') { closePanels(); setEffectsOpen(true); }
    }, [signedIn, entitlements.loading, entitlements.features, isPlatformAdmin, requestPlanFeature, changeNoiseMode, toggleCaptions, closePanels]);

    // ── Full screen ──
    useEffect(() => {
        const sync = () => setIsFullscreen(!!document.fullscreenElement && document.fullscreenElement === roomRef.current);
        document.addEventListener('fullscreenchange', sync);
        return () => document.removeEventListener('fullscreenchange', sync);
    }, []);
    const toggleFullscreen = useCallback(() => {
        if (!document.fullscreenEnabled) { showNotice('Full screen isn’t available in this browser.'); return; }
        if (document.fullscreenElement) void document.exitFullscreen();
        else void roomRef.current?.requestFullscreen().catch(() => showNotice('Full screen was blocked by your browser.'));
    }, [showNotice]);

    // ── Spotlight & stage (host/co-host) ──
    const setSpotlightFor = useCallback((peerId: string | null) => {
        signaling.request('setSpotlight', { targetPeerId: peerId }).catch(() => showNotice('Spotlight could not be changed. Try again.'));
    }, [showNotice]);
    const setStageFor = useCallback((peerId: string, onStage: boolean) => {
        signaling.request('setStage', { targetPeerId: peerId, onStage }).catch(() => showNotice('The stage could not be changed. Try again.'));
    }, [showNotice]);

    // ── Who is speaking (grid highlight, People panel, active speaker on page 1) ──
    const speakingTracks = useMemo(() => [
        { id: myPeerIdRef.current || 'self', track: localStream?.getAudioTracks()[0], muted: audioMuted },
        ...Array.from(peers.values()).map(p => ({ id: p.peerId, track: p.audioTrack, muted: !!p.audioMuted })),
        // eslint-disable-next-line react-hooks/exhaustive-deps
    ], [localStream, audioMuted, peers, connected]);
    const { speaking, activeSpeaker } = useSpeaking(speakingTracks);

    // ── Report a problem ──
    const collectDiagnostics = useCallback(async () => {
        const devices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
        const settings = (track?: MediaStreamTrack) => track ? { label: track.label, state: track.readyState, enabled: track.enabled, muted: track.muted, ...track.getSettings?.(), deviceId: undefined, groupId: undefined } : null;
        const connection = (navigator as any).connection;
        return {
            time: new Date().toISOString(), userAgent: navigator.userAgent, language: navigator.language,
            screen: `${window.screen.width}x${window.screen.height}@${window.devicePixelRatio}`, online: navigator.onLine,
            network: connection ? { type: connection.effectiveType, downlink: connection.downlink, rtt: connection.rtt } : undefined,
            meeting: { connected, reconnecting: restoring, role: myRole, participants: peers.size + 1, webinar, mediaRelay: media.canSend, sharing: screenSharing, captions: captionsOn, effect: effectLabel(effect), effectStatus },
            microphone: settings(localStreamRef.current?.getAudioTracks()[0]), camera: settings(localStreamRef.current?.getVideoTracks()[0]),
            devices: devices.slice(0, 20).map(d => ({ kind: d.kind, label: d.label || '(hidden until permission)' })),
            lastNotice: notice || cameraNotice || undefined,
        };
    }, [connected, restoring, myRole, peers.size, webinar, screenSharing, captionsOn, effect, effectStatus, notice, cameraNotice]);

    const connectionMessage = mediaRecovery === 'failed' ? 'Media recovery failed. Rejoin if audio is unavailable.'
        : mediaRecovery === 'recovering' ? 'Restoring your media connection…'
        : audioOnly || !measuredPoorConnection || networkProfile === 'good' ? ''
        : networkProfile === 'audio-only' ? 'Camera video is paused to keep audio clear.' : 'Video quality is reduced because of a weak connection.';
    const isUrgentRecoveryAlert = mediaRecovery === 'failed' || mediaRecovery === 'recovering';
    const connectivityToastMessage = isUrgentRecoveryAlert
        ? connectionMessage
        : (connectionMessage && Date.now() >= weakAlertDismissedUntil ? connectionMessage : '');

    const secureActivities = requiredE2eeRef.current;
    const activityOnStage = activitiesOpen && (!secureActivities || !!e2eeRef.current);
    const sidePanelOpen = chatOpen || participantsOpen || hostToolsOpen || effectsOpen || broadcastOpen;
    const browserSupportsCapture = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    const captureUnavailableReason = !browserSupportsCapture
        ? window.isSecureContext
            ? 'Screen capture is unavailable in this browser. Open this meeting on a computer to present. You can stay here to watch.'
            : 'Open the meeting using its trusted HTTPS address to share your screen.'
        : !canPublishRef.current
            ? 'Ask the host to invite you on stage before sharing.'
            : myRole !== 'host' && !roomSettings.allowScreenShare
                ? 'Ask the host to allow screen sharing.'
                : audioOnly ? 'Open More, then Connection quality, and turn off Audio-only to share your screen.' : undefined;
    const manager = myRole === 'host' || myRole === 'co-host';
    const restoreFormatFocus = () => {
        const opener = formatOpener.current;
        formatOpener.current = null;
        if (opener?.isConnected) opener.focus();
        else roomRef.current?.querySelector<HTMLButtonElement>('[aria-controls="meeting-more-controls"]')?.focus();
    };
    const closeActivityPanel = () => { setActivitiesOpen(false); setHostToolsOpen(false); setBroadcastOpen(false); restoreFormatFocus(); };
    const currentEncryptionManager = e2eeRef.current;
    const encryptedNotes = useMemo(() => currentEncryptionManager ? {
        manager: currentEncryptionManager,
        isKeyHolder: () => e2eeKeyHolderRef.current === myPeerIdRef.current,
        moderators: () => [...e2eeBundlesRef.current.values()].filter(bundle => {
            const role = bundle.peerId === myPeerIdRef.current ? myRoleRef.current : peersRef.current.get(bundle.peerId)?.role;
            return role === 'host' || role === 'co-host';
        }).map(bundle => ({peerId:bundle.peerId,kemPublicKey:bundle.kemPublicKey})),
        signingKeyFor: (peerId: string) => e2eeBundlesRef.current.get(peerId)?.signingPublicKey,
    } : undefined, [currentEncryptionManager]);

    if (waitingAdmission) return <WaitingAdmission mode={waitingAdmission} meetingCode={meetingCode || ''} onLeave={handleLeave} />;
    if (joinFailure) return <main className="waiting-admission meeting-join-failure"><div>
        <span className="mi" aria-hidden="true">block</span>
        <h1>{joinFailure.title}</h1>
        <p role="alert">{joinFailure.detail}</p>
        <div className="waiting-admission-actions">
            <button type="button" onClick={() => navigate(meetingPreviewPath, { replace: true })}>Try again</button>
            <button type="button" className="btn-text" onClick={() => navigate('/app')}>Back to meetings</button>
        </div>
    </div></main>;

    function openFormatAction(action: FormatAction, opener: HTMLButtonElement) {
        if (action === 'captions') { toggleCaptions(); return; }
        closePanels();
        formatOpener.current = opener;
        if (action === 'breakouts' || action === 'host') {
            if (action === 'breakouts') setBreakoutsOpen(true);
            else setHostToolsOpen(true);
            requestAnimationFrame(() => roomRef.current?.querySelector<HTMLButtonElement>(
                action === 'breakouts' ? '#meeting-breakouts .panel-close' : '#meeting-host-tools .panel-close',
            )?.focus());
        }
        else { setTabRequest({ tab: action }); setActivitiesOpen(true); }
    }

    const visibleFormatActions = connected ? format.actions.filter(action => action !== 'host' || manager) : [];

    return (
        <div className="meeting-room" data-deployment-look={deploymentLook} data-meeting-kind={meetingKind} data-captions-on={captionsOn} data-chat-open={chatOpen} data-muted-notice={mutedSpeechNotice && audioMuted ? 'true' : undefined} ref={roomRef} data-fullscreen={isFullscreen || undefined}>
            <div className="meeting-top-bar">
                <div className="top-bar-left">
                    <TenantBrand branding={organisationBranding} meeting />
                    <span className={`qsvc-env-pill qsvc-env-pill--${deploymentLook}`} title={deploymentLookInfo.description}>
                        <span className="qsvc-env-dot" aria-hidden="true" />
                        <span className="mi" aria-hidden="true">{deploymentLookInfo.icon}</span>
                        <span className="qsvc-env-pill-text">{deploymentLookInfo.shortLabel}</span>
                    </span>
                    <button type="button" className="meeting-info-trigger" onClick={openInformation} aria-label="Meeting information" aria-haspopup="dialog" aria-expanded={informationOpen} title="Meeting information">
                        <span className="mi" aria-hidden="true">info</span>
                    </button>
                    <div className="meeting-local-clock" title={`Your local time · ${timeZone}`} aria-label={`Your local time is ${localTime}, ${localDate}, ${timeZone}`}>
                        <time dateTime={clockNow.toISOString()}>{localTime}</time>
                        <span className="meeting-local-clock-meta"><span>{localDate}</span><span className="meeting-local-clock-zone">{timeZoneLabel}</span></span>
                    </div>
                </div>
                <div className="top-bar-center">
                    <h1 className="meeting-room-title" data-length={meetingTitleLength} title={meetingTitle || 'Meeting'} aria-label={meetingTitle || 'Meeting'}>{displayedMeetingTitle}</h1>
                    <span className="meeting-timer">{formatDuration(duration)}</span>
                    <div className="top-bar-chips">
                        {roomSettings.locked && <span className="qs-topchip" role="status"><span className="mi" aria-hidden="true">lock</span>Meeting locked</span>}
                        {liveStreaming?.active && (myRole === 'host'
                            ? <button type="button" className="recording-indicator live-stream-chip" onClick={() => { closePanels(); setBroadcastOpen(true); }} title="Open live broadcast controls"><span className="live-dot" aria-hidden="true" /><span className="mi" aria-hidden="true">live_tv</span><span>Live · {liveStreaming.provider === 'facebook' ? 'Facebook' : liveStreaming.provider === 'youtube' ? 'YouTube' : 'Custom RTMPS'}</span></button>
                            : <span className="recording-indicator" role="status"><span className="live-dot" aria-hidden="true" /><span className="mi" aria-hidden="true">live_tv</span>Streaming to {liveStreaming.provider}</span>)}
                        {roomRecording && <span className="recording-indicator" role="status"><span className="mi mi-sm" aria-hidden="true">fiber_manual_record</span> {roomRecording.displayName} is recording</span>}
                        {(() => {
                            const presenters = Array.from(peers.values()).filter(p => p.presenting).map(p => p.displayName);
                            return presenters.length > 0 && <span className="qs-topchip" role="status" title={presenters.length === 1 ? `${presenters[0]} is presenting` : `${presenters.join(', ')} are presenting`}><span className="mi" aria-hidden="true">present_to_all</span><span className="qs-topchip-text">{presenters.length === 1 ? `${presenters[0]} presenting` : `${presenters.join(', ')} presenting`}</span></span>;
                        })()}
                        {spotlightId && <span className="qs-topchip qs-topchip--spot" title={`Spotlight: ${spotlightId === myPeerIdRef.current ? 'You' : peers.get(spotlightId)?.displayName || 'participant'}`}><span className="mi" aria-hidden="true">star</span><span className="qs-topchip-text">Spotlight: {spotlightId === myPeerIdRef.current ? 'You' : peers.get(spotlightId)?.displayName || 'participant'}</span>{manager && <button type="button" onClick={() => setSpotlightFor(null)}>Remove</button>}</span>}
                        {webinar && (() => {
                            const audience = (manager || myOnStage ? 0 : 1) + Array.from(peers.values()).filter(p => p.role !== 'host' && p.role !== 'co-host' && !p.onStage).length;
                            return <span className="qs-topchip qs-topchip--spot" title={!manager && !myOnStage ? 'You are in the audience' : format.label}><span className="mi" aria-hidden="true">{format.icon}</span><span className="qs-topchip-text">{!manager && !myOnStage ? 'Audience' : myOnStage && !manager ? 'On stage' : 'On stage'}{audience > 0 ? ` · ${audience} watching` : ''}</span></span>;
                        })()}
                    </div>
                </div>
                <div className="top-bar-right">
                    {externalConference && <span className="qs-topchip" role="status">External conference: Bharat VC{externalConference.status === 'connecting' ? ' · Connecting' : externalConference.status === 'unknown' ? ' · Status uncertain' : ''}</span>}
                    {connected && (
                        <EncryptionBadge
                            e2eeEnabled={e2eeEnabled}
                            active={e2eeActive}
                            securityCode={securityCode}
                            participants={peers.size + 1}
                            activeServices={[
                                roomRecording ? `Cloud recording (${roomRecording.displayName})` : '',
                                liveStreaming?.active ? `Live broadcast (${liveStreaming.provider})` : '',
                                externalConference ? `Room gateway (${externalConference.provider})` : '',
                                serverSpeechActive ? 'Server speech captions' : '',
                            ].filter(Boolean)}
                        />
                    )}
                    <span className="participant-count"><span className="mi mi-sm">group</span> {peers.size + 1}</span>
                </div>
            </div>

            <div className="meeting-chrome-row">
            <div className="meeting-stage-toolbar">
                {sharedTab && <nav className="shared-stage-tabs" aria-label="Meeting views">
                    <button type="button" aria-pressed={!activitiesOpen} onClick={() => setActivitiesOpen(false)}>Camera &amp; screen</button>
                    <button type="button" aria-pressed={activitiesOpen && tabRequest?.tab === sharedTab} onClick={() => { setTabRequest({ tab: sharedTab }); setActivitiesOpen(true); }}>
                        Shared {({board:'whiteboard', polls:'polls', questions:'Q&A', notes:'notes', files:'files'})[sharedTab]}
                    </button>
                </nav>}
                {visibleFormatActions.length > 0 && (
                    <div className="meeting-format-tools" role="group" aria-label={`${format.label} tools`}>
                        <div className="meeting-format-shortcuts">
                            <span className="meeting-format-label"><span className="mi" aria-hidden="true">{format.icon}</span>{format.label}</span>
                            {visibleFormatActions.map(action => {
                                const item = FORMAT_ACTIONS[action];
                                return <button key={action} type="button" aria-pressed={action === 'captions' ? captionsOn : undefined}
                                    aria-expanded={action === 'captions' ? undefined : action === 'breakouts' ? breakoutsOpen :
                                        action === 'host' ? hostToolsOpen : undefined}
                                    aria-controls={action === 'breakouts' && breakoutsOpen ? 'meeting-breakouts' :
                                        action === 'host' && hostToolsOpen ? 'meeting-host-tools' : undefined}
                                    onClick={event => openFormatAction(action, event.currentTarget)}>
                                    <span className="mi" aria-hidden="true">{item.icon}</span>{item.label}
                                </button>;
                            })}
                        </div>
                    </div>
                )}
                <div className="meeting-processor-slot" ref={setCaptionStatusHost} />
                {screenSharing && (
                    <div className="presenting-banner" role="group" aria-label="Screen sharing controls">
                        <span className="mi presenting-banner-icon" aria-hidden="true">screen_share</span>
                        <span className="presenting-banner-text" role="status"><span className="presenting-full">{screenShareRelayUnavailable ? 'Screen preview is local while the connection recovers' : screenShareReady ? `You are presenting to everyone${screenPaused ? ' (Paused)' : ''}` : 'Starting screen sharing…'}</span><span className="presenting-short">{screenShareRelayUnavailable ? 'Local preview' : screenShareReady ? (screenPaused ? 'Paused' : 'Presenting') : 'Starting…'}</span></span>
                        <div className="presenting-banner-actions">
                            {manager && (!secureActivities || encryptedNotes) && <button type="button" className="btn-banner-action" onClick={() => setShareScreenModalOpen(true)}>Activities</button>}
                            <button type="button" className="btn-banner-action" onClick={togglePauseScreenShare} disabled={!screenShareReady} title={!screenShareReady ? 'Screen sharing is starting' : screenPaused ? 'Resume screen sharing' : 'Pause screen sharing'}>
                                <span className="mi" aria-hidden="true">{screenPaused ? 'play_arrow' : 'pause'}</span>
                                {screenPaused ? 'Resume' : 'Pause'}
                            </button>
                            <button type="button" className="btn-banner-stop" onClick={() => void stopScreenShare()} title="Stop presenting your screen">
                                <span className="mi" aria-hidden="true">stop_screen_share</span>
                                Stop presenting
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {mutedSpeechNotice && audioMuted && <div className="muted-speech-notice" role="status">
                <span className="mi mi-sm" aria-hidden="true">mic_off</span>
                <span>You’re speaking while muted.</span>
                <button type="button" className="btn-text" onClick={handleToggleAudio}>Unmute mic</button>
            </div>}

            <div className="meeting-hud-rail" aria-live="polite">
                {incomingChatMessage && !chatOpen && <div className="meeting-chat-flash">
                    <MeetingToast key={incomingChatMessage.id} onDismiss={dismissChatFlash}>
                        <button type="button" className="meeting-chat-flash-open" onClick={() => {
                            dismissChatFlash(); closePanels(); setChatOpen(true);
                        }} aria-label={`Open chat from ${incomingChatMessage.displayName}: ${incomingChatMessage.content.slice(0, 160)}`}>
                            <span className="meeting-chat-flash-sender">{incomingChatMessage.displayName}</span>
                            <span className="meeting-chat-flash-text">{incomingChatMessage.content}</span>
                        </button>
                    </MeetingToast>
                </div>}
                <div className="meeting-room-status">
                    <div className="meeting-notices">
                        {connected && connectivityToastMessage && (
                            <ConnectionNotice
                                key={connectivityToastMessage}
                                message={connectivityToastMessage}
                                onDismiss={() => {
                                    if (!isUrgentRecoveryAlert) setWeakAlertDismissedUntil(Date.now() + 120_000);
                                }}
                                onOpenQuality={() => {
                                    if (!isUrgentRecoveryAlert) setWeakAlertDismissedUntil(Date.now() + 120_000);
                                    closePanels();
                                    setQualityOpen(true);
                                }}
                            />
                        )}
                        {roomTransitioning && <div className="meeting-notice" role="status">Moving rooms and setting up your secure media…</div>}
                        {currentBreakoutName && !roomTransitioning && <div className="meeting-notice">Breakout room: {currentBreakoutName} <button type="button" onClick={() => { void moveToBreakout(null).catch(error => showNotice(error instanceof Error ? error.message : 'The main meeting could not be opened.')); }}>Return to main meeting</button></div>}
                        {recordingStatus && (recordingStatus.startsWith('Recording saved') || recordingStatus.startsWith('Unsaved copy discarded.') || recordingStatus === 'Recording could not be saved.'
                            ? <MeetingToast key={recordingStatus} onDismiss={dismissRecordingStatus}><span>{recordingStatus}</span>{recordingStatus === 'Recording saved to cloud storage.' && <a href={`/recordings/${encodeURIComponent(meetingCode || '')}`}>Manage recordings</a>}</MeetingToast>
                            : <div className="meeting-recording-status" role="status">{recordingStatus}
                            {pendingRecording.current ? <details><summary>Recording actions</summary><button type="button" onClick={() => void savePendingRecording()}>Retry saving</button><button type="button" onClick={() => { const pending = pendingRecording.current; if (pending) recordingManager.downloadLocally(pending.blob, `QS-VC-${meetingCode}.${pending.format}`); }}>Download unsaved copy</button><button type="button" onClick={() => { if (window.confirm('Discard the unsaved recording? This copy cannot be recovered.')) { pendingRecording.current = null; recordingManager.pending = null; setRecordingStatus('Unsaved copy discarded. You can leave the meeting.'); } }}>Discard unsaved copy</button></details> : <a href={`/recordings/${encodeURIComponent(meetingCode || '')}`}>Manage recordings</a>}
                        </div>)}
                        {!connected && !restoring && reconnectMode !== 'offline' && !connectionLost && !roomTransitioning && (
                            <div className="meeting-notice" role="status">
                                <span className="mi mi-sm meeting-spin" aria-hidden="true">progress_activity</span>
                                <span>{attempt > 0 ? 'Trying to reconnect to the meeting…' : 'Connecting to the meeting…'}</span>
                                {attempt > 0 && <button type="button" className="btn-outline" onClick={onRetryNow}>Try now</button>}
                            </div>
                        )}
                        {!connected && (restoring || reconnectMode === 'offline') && !connectionLost && (
                            <div className="meeting-notice" role="status">
                                <span className={reconnectMode === 'offline' ? 'mi mi-sm' : 'mi mi-sm meeting-spin'} aria-hidden="true">{reconnectMode === 'offline' ? 'wifi_off' : 'progress_activity'}</span>
                                <span>{reconnectMode === 'offline'
                                    ? 'No internet connection. Waiting to reconnect…'
                                    : 'Reconnecting… Getting you back into the meeting.'}</span>
                                {reconnectMode !== 'offline' && <button type="button" className="btn-outline" onClick={onRetryNow}>Try now</button>}
                            </div>
                        )}
                        {connectionLost && <div className="meeting-notice" role="alert">{disconnectMessage || 'Connection lost. Check your internet connection, then rejoin.'}
                            <button className="btn-outline" onClick={() => navigate(meetingPreviewPath, { replace: true })}>Rejoin meeting</button>
                        </div>}
                        {knocks.length > 0 && (myRole === 'host' || myRole === 'co-host') && <div className="meeting-knock" role="alert">
                            <span className="mi" aria-hidden="true">person_add</span>
                            <p>{knocks.length === 1 ? <><strong>{knocks[0].displayName}</strong> {knocks[0].isExternal && <span className="qsvc-ext-badge">EXT</span>} wants to join</> : <><strong>{knocks.length} people</strong> want to join</>}</p>
                            {knocks.length === 1 ? <>
                                <button type="button" className="btn-text" onClick={() => answerKnock(knocks[0].peerId, false)}>Deny</button>
                                <button type="button" className="btn-outline" onClick={() => answerKnock(knocks[0].peerId, true)}>Admit</button>
                            </> : <button type="button" className="btn-outline" onClick={() => { closePanels(); setHostToolsOpen(true); }}>View all</button>}
                        </div>}
                        {(cameraNotice || notice) && <MeetingToast key={notice || cameraNotice} onDismiss={notice ? dismissNotice : dismissCameraNotice}>
                            <span>{notice || cameraNotice}</span>
                            {!notice && cameraNotice && videoOff && sessionActive.current && <button type="button" className="btn-text" onClick={handleToggleVideo}>Start camera</button>}
                        </MeetingToast>}
                    </div>
                </div>
            </div>
            </div>

            <div className="meeting-content" data-activity-stage={activityOnStage || undefined} data-activity-dock={activityOnStage && webinar && !sharedTab || undefined}>
                {(!secureActivities || encryptedNotes) && <MeetingCollaboration sharedTab={sharedTab} key={`${meetingCode}:${roomJoinEpoch}:${secureActivities}`} open={activitiesOpen} tabRequest={tabRequest} onSelectTab={tab => setTabRequest({ tab })}
                    connected={connected && (!secureActivities || e2eeActive)} role={myRole} myPeerId={myPeerIdRef.current}
                    onClose={closeActivityPanel} encryptedNotes={secureActivities ? encryptedNotes : undefined} canShareFiles={myRole === 'host' || roomSettings.allowFileShare === true} canEditBoard={myRole === 'host' || ((!webinar || canPublish) && roomSettings.allowScreenShare === true)} />}
                <div ref={videoAreaRef} className={`video-area ${sidePanelOpen ? 'with-panel' : ''}`}>
                    <VideoGrid localStream={displayedLocalStream} localCameraTracks={Object.fromEntries(additionalCameras.map(camera => [camera.source, camera.track]))} siteLocation={state.siteLocation} userId={session.profile?.id} localScreenTrack={screenStream?.getVideoTracks()[0]} myPeerId={myPeerIdRef.current} myRole={myRole} myIsExternal={myIsExternal} myOnStage={myOnStage} peers={peers} displayName={displayName} videoOff={videoOff} audioMuted={audioMuted} handRaised={handRaised} sharing={screenSharing}
                        defaultLayout={format.layout} viewMode={viewMode} tilesPerPage={tilesPerPage} webinar={webinar} speaking={speaking} activeSpeaker={activeSpeaker} spotlightId={spotlightId} pinnedId={pinnedId}
                        canManage={manager} onPin={setPinnedId} onSpotlight={setSpotlightFor} onToggleStage={setStageFor} />
                    <RemoteAudio peers={peers} volume={privateConversation ? focusPrivateAudio ? 0 : 0.24 : translatedSpeaking ? 0.2 : 1} outputDeviceId={audioOutputId} onOutputError={reportAudioOutputError} />
                    {privateAudioTrack && <PrivateAudioPlayback track={privateAudioTrack} outputDeviceId={audioOutputId} onOutputError={reportAudioOutputError} />}
                    <PrivateConversationPanel invite={privateInvite} active={privateConversation} microphoneMuted={privateMicMuted} focusAudio={focusPrivateAudio}
                        onAccept={acceptPrivateConversation} onDecline={declinePrivateConversation} onCancel={cancelPrivateConversationInvite}
                        onEnd={endPrivateConversation} onToggleMicrophone={() => void togglePrivateMicrophone()} onToggleFocusAudio={togglePrivateFocusAudio} />
                    <ReactionsOverlay reactions={reactions} pickerOpen={reactionsOpen} onSendReaction={handleSendReaction} onClosePicker={closeReactions} onExpire={expireReaction} />
                    <MeetingCaptions statusHost={captionStatusHost} translatedSpeaking={translatedSpeaking} e2eeActive={e2eeActive} stopRecognition={stopSpeechRecognition} open={languageOpen} onClose={closeLanguage} connected={connected} audioMuted={audioMuted} speakingLanguage={speechLanguage.code} hasSavedSpeakingLanguage={speechLanguage.source === 'saved'} onSpeakingLanguageChange={chooseLanguage} onUseDetectedLanguage={applyDetectedLanguage} displayName={displayName} myPeerId={getMyPeerId} onSpeakingChange={handleTranslatedSpeaking}
                        showCaptions={captionsOn} onShowCaptionsChange={changeCaptionVisibility} shareSpeech={shareSpeech} onShareSpeechChange={setShareSpeech}
                        getMicTrack={getCaptionMicTrack} micReady={Boolean(processedAudioTrackRef.current?.readyState === 'live' || localStream?.getAudioTracks().some(track => track.readyState === 'live'))} micTrackVersion={micTrackVersion} activationSeq={captionActivationSeq}
                        isHost={manager} meetingCode={meetingCode}
                        canShareSpeech={canPublish} viewOnly={!signedIn || (!canPublish && webinar)} />
                </div>

                {breakoutsOpen && <MeetingBreakouts connected={connected} isHost={myRole === 'host'} currentRoomId={currentRoomId} transitioning={roomTransitioning} participants={[{ peerId: myPeerIdRef.current || 'self', displayName: `${displayName} (You)` }, ...Array.from(peers.values()).map(peer => ({ peerId: peer.peerId, displayName: peer.displayName }))]} onJoin={moveToBreakout} onClose={() => { setBreakoutsOpen(false); restoreFormatFocus(); }} />}
                {chatOpen && <MeetingChat myPeerId={myPeerIdRef.current} messages={chatMessages} draft={chatDraft} setDraft={setChatDraft} onSend={handleSendChat} onClose={closeChat} onOpenFiles={() => { closePanels(); setTabRequest({ tab: 'files' }); setActivitiesOpen(true); }} />}

                {participantsOpen && (
                    <ParticipantsPanel peers={peers} displayName={displayName} myPeerId={myPeerIdRef.current || 'self'} myRole={myRole} myIsExternal={myIsExternal} myOnStage={myOnStage} audioMuted={audioMuted} videoOff={videoOff} handRaised={handRaised} presenting={screenSharing}
                        speaking={speaking} webinar={webinar} spotlightId={spotlightId} canManage={manager}
                        meetingCode={meetingCode} rosterToken={rosterToken} refreshTick={rosterRefreshTick}
                        onOpenInvite={signedIn || manager ? () => setInviteModalOpen(true) : undefined}
                        onSpotlight={setSpotlightFor} onToggleStage={setStageFor}
                        canStartPrivateConversation={signedIn && manager && connected && (isPlatformAdmin || !entitlements.loading)} privateConversationLimitLabel={privateConversationLimitLabel}
                        privateConversationPeerId={privateConversation?.otherPeerId || privateInvite?.otherPeerId || null}
                        privateConversationStatus={privateConversation ? 'active' : privateInvite?.direction === 'outgoing' ? 'outgoing' : 'idle'}
                        onTransferHost={async peerId => { await signaling.request('transferHost', { targetPeerId: peerId }); }} onStartPrivateConversation={startPrivateConversation} onClose={() => { setParticipantsOpen(false); focusMeetingControl('meeting-participants-panel'); }} />
                )}
                {secureActivities && !encryptedNotes && activitiesOpen && <section className="side-panel" id="meeting-activities">
                    <div className="panel-header"><h3>Meeting activities</h3><button type="button" className="panel-close" aria-label="Close meeting activities" onClick={closeActivityPanel}><span className="mi" aria-hidden="true">close</span></button></div>
                    <p role="status">Waiting for the meeting key to open secure notes.</p>
                </section>}
                {effectsOpen && <BackgroundEffects effect={effect} onChange={chooseEffect} preview={effectPreview} cameraOn={!videoOff && !!localStream?.getVideoTracks().some(t => t.readyState === 'live')}
                    status={effectStatus} error={effectError} onStartCamera={handleToggleVideo} onClose={() => setEffectsOpen(false)} />}
                {hostToolsOpen && manager && <HostMeetingTools onOpenBroadcast={myRole === 'host' ? () => { closePanels(); setBroadcastOpen(true); } : undefined} isLiveStreaming={Boolean(liveStreaming?.active)} liveStreamProvider={liveStreaming?.provider ?? null} e2eeEnabled={e2eeEnabled} roomDevicesEnabled={roomDevicesEnabled && !webinar && Boolean(getToken())} webinar={webinar} role={myRole} myPeerId={myPeerIdRef.current} participants={[{ peerId: myPeerIdRef.current, displayName, role: myRole, isExternal: myIsExternal, onStage: canPublish, audioMuted, videoOff, handRaised }, ...Array.from(peers.values()).map(peer => ({ ...peer, role: peer.role || 'member', videoOff: peer.videoOff ?? !peer.videoTrack }))]} settings={roomSettings} onToggleStage={setStageFor} onClose={closeActivityPanel} onEndMeeting={() => setLeaveOpen(true)} />}
                {broadcastOpen && myRole === 'host' && (
                    <aside className="side-panel host-meeting-tools meeting-broadcast-drawer" id="meeting-broadcast" aria-label="Live broadcast controls">
                        <div className="panel-header">
                            <div>
                                <h2>Live broadcast</h2>
                                <p>Stream visible video and audio to YouTube, Facebook, or custom RTMPS.</p>
                            </div>
                            <button type="button" className="panel-close" aria-label="Close live broadcast" onClick={closeActivityPanel}>
                                <span className="mi" aria-hidden="true">close</span>
                            </button>
                        </div>
                        <div className="host-tools-content">
                            <div ref={setBroadcastSlot} />
                        </div>
                    </aside>
                )}
            </div>

            <MeetingSessionReport open={sessionReportOpen} meetingCode={meetingCode || ''} connected={connected} onClose={() => setSessionReportOpen(false)} />
            <ConnectionQualityPanel connectionMessage={connectionMessage} audioOnly={audioOnly} networkProfile={networkProfile} qualityPreference={qualityPreference} onQualityPreferenceChange={async preference => {
                profileRevision.current++;
                qualityPreferenceRef.current = preference;
                setQualityPreference(preference);
                try { localStorage.setItem(MEETING_VIDEO_QUALITY_KEY, preference); } catch { /* The current meeting setting still applies. */ }
                qualityStreak.current = { good: 0, poor: 0 };
                const targetProfile = audioOnlyRef.current ? 'audio-only' : preference === 'high' ? 'good' : 'poor';
                await media.setNetworkProfile(targetProfile, !audioOnlyRef.current);
                profileRef.current = targetProfile;
                setNetworkProfile(targetProfile);
                setMeasuredPoorConnection(false);
            }} onAudioOnlyChange={async enabled => {
                profileRevision.current++;
                const targetProfile = enabled ? 'audio-only' : qualityPreferenceRef.current === 'high' ? 'good' : 'poor';
                await media.setNetworkProfile(targetProfile);
                audioOnlyRef.current = enabled; setAudioOnly(enabled);
                profileRef.current = targetProfile; setNetworkProfile(profileRef.current);
                qualityStreak.current = { good: 0, poor: 0 };
                setMeasuredPoorConnection(false);
                if (enabled) {
                    applyMute('video', true);
                    await stopScreenShare();
                }
                else showNotice('Audio-only is off. Start your camera when ready.');
            }} onOpenReport={connected && signedIn && (isMeetingOwner || isPlatformAdmin) ? () => setSessionReportOpen(true) : undefined} open={qualityOpen} connected={connected} getStats={getQualityStats} onSample={reportQualitySample} onClose={() => setQualityOpen(false)} />
            <MultiCameraPanel open={multiCameraOpen} onClose={() => setMultiCameraOpen(false)} cameras={additionalCameras} primaryDeviceId={localStream?.getVideoTracks()[0]?.getSettings().deviceId} canStart={connected && !roomTransitioning && !videoOff && pageVisible && canPublishRef.current && roomSettings.allowCamera} onStart={async deviceId => { if (roomTransitionBusy.current || !connected || videoOff || document.hidden || !canPublishRef.current || !roomSettingsRef.current.allowCamera) throw new Error('Start your main camera and check host camera permissions first.'); await multiCameraRef.current!.startCamera(deviceId, localStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId); }} onStop={source => multiCameraRef.current!.stopCamera(source)} />
            <MeetingLiveStreaming container={broadcastSlot} onClosePanel={closeActivityPanel} meetingCode={meetingCode || ''} isHost={myRole === 'host'} connected={connected} e2eeRequired={e2eeEnabled} meetingKind={meetingKind} onDisableE2EE={myRole === 'host' && signedIn && !currentBreakoutName ? disableE2EEToStream : undefined} disableE2EEReason={currentBreakoutName ? 'Return to the main meeting to turn off end-to-end encryption.' : !signedIn ? 'Sign in as the meeting host to change encryption settings and broadcast.' : undefined} onRequestUpgrade={() => requestPlanFeature('cloud_recording')} onNotice={showNotice} onStreamingChange={async value => { await signaling.request('liveStreamState', value); setLiveStreaming(value.active ? value : null); }} createComposite={() => createMeetingComposite(() => videoAreaRef.current, () => [...(privateConversationRef.current ? [] : localStreamRef.current?.getAudioTracks() || []), ...(screenStreamRef.current?.getAudioTracks() || []), ...Array.from(peersRef.current.values()).flatMap(peer => [peer.audioTrack, peer.screenAudioTrack].filter((track): track is MediaStreamTrack => !!track))], `QS-VC ${meetingCode}`)} />
            <MeetingPictureInPicture ref={pictureInPictureRef} cameraStartAllowed={pageVisible} peers={peers} localStream={displayedLocalStream} localScreenTrack={screenStream?.getVideoTracks()[0]} sharing={screenSharing} displayName={displayName} videoOff={videoOff} audioMuted={audioMuted} activeSpeaker={activeSpeaker} onToggleAudio={handleToggleAudio} onToggleVideo={handleToggleVideo} onNotice={showNotice} onOpenChange={setPictureInPictureOpen} />
            <ControlBar
                onOpenBreakouts={() => { closePanels(); setBreakoutsOpen(true); }}
                onOpenQuality={() => { closePanels(); setQualityOpen(true); }} onOpenMultiCamera={() => { closePanels(); setMultiCameraOpen(true); }} onRecordLocally={() => { void handleToggleRecording('local'); }}
                featureMinimumPlans={entitlements.featureMinimumPlans} onExplainAccess={showNotice}
                pictureInPicture={pictureInPictureOpen} onTogglePictureInPicture={() => { void pictureInPictureRef.current?.toggle(); }}
                signedIn={signedIn}
                captionsLocked={false}
                effectsLocked={!isPlatformAdmin && (entitlements.loading || !hasFeature(entitlements, 'background_effects'))}
                noiseMode={noiseMode}
                aiNoiseSuppressionLocked={!isPlatformAdmin && (entitlements.loading || !hasFeature(entitlements, 'ai_noise_suppression'))}
                onChangeNoiseMode={changeNoiseMode}
                onRequirePlanFeature={requestPlanFeature}
                onSignInForExtras={() => window.dispatchEvent(new CustomEvent('qsvc:upgrade-required', { detail: { requiredPlan: 'starter', returnTo: `${location.pathname}${location.search}${location.hash}` } }))}
                activitiesOpen={activitiesOpen} hostToolsOpen={hostToolsOpen}
                onToggleActivities={() => { closePanels(); setActivitiesOpen(!activitiesOpen); }}
                onToggleHostTools={manager ? () => { closePanels(); setHostToolsOpen(!hostToolsOpen); } : undefined}
                viewMode={viewMode} onChangeView={changeView} tilesPerPage={tilesPerPage} onChangeTilesPerPage={changeTiles}
                audioOutputId={audioOutputId} audioOutputDevices={audioOutputDevices} audioOutputSupported={audioOutputSupported}
                onAudioOutputChange={setAudioOutputId} onChooseAudioOutput={audioOutputPickerSupported ? chooseAudioOutput : undefined}
                captionsOn={captionsOn} onToggleCaptions={toggleCaptions}
                fullscreen={isFullscreen} onToggleFullscreen={toggleFullscreen}
                effectsOn={effect.kind !== 'none'} onOpenEffects={() => { closePanels(); setEffectsOpen(true); }}
                onReportProblem={() => setReportOpen(true)}
                audioMuted={audioMuted} videoOff={videoOff} screenSharing={screenSharing}
                isRecording={isRecording} canRecord={myRole === 'host' && !!getToken()} cloudRecordingBlocked={e2eeEnabled} recordingTrialBlocked={!isPlatformAdmin && entitlements.status === 'trial_active'} recordingLocked={!isPlatformAdmin && (entitlements.loading || !hasFeature(entitlements, 'cloud_recording'))}
                isLiveStreaming={Boolean(liveStreaming?.active)} broadcastOpen={broadcastOpen} canBroadcast={myRole === 'host' && !!getToken()} broadcastTrialBlocked={!isPlatformAdmin && entitlements.status === 'trial_active'} broadcastLocked={!isPlatformAdmin && (entitlements.loading || !hasFeature(entitlements, 'live_broadcasting'))}
                onOpenBroadcast={() => { closePanels(); setBroadcastOpen(!broadcastOpen); }}
                chatOpen={chatOpen} participantsOpen={participantsOpen}
                unreadChat={unreadChat}
                permissions={PERMISSION_KEYS.map(key => ({
                    key, label: PERMISSION_LABELS[key], unread: unreadPermissions.includes(key),
                    allowed: (key === 'allowScreenShare' || key === 'allowFileShare' ? myRole === 'host' : manager) || roomSettings[key] === true,
                }))}
                onReviewPermission={key => setUnreadPermissions(current => current.filter(permission => permission !== key))}
                handRaised={handRaised} reactionsOpen={reactionsOpen}
                onToggleReactions={() => { closePanels(); setReactionsOpen(!reactionsOpen); }}
                languageOpen={languageOpen}
                onToggleLanguage={() => { closePanels(); setLanguageOpen(!languageOpen); }}
                onToggleAudio={handleToggleAudio} onToggleVideo={handleToggleVideo}
                onToggleScreen={screenSharing || browserSupportsCapture || (manager && (!secureActivities || !!encryptedNotes)) ? handleScreenShare : undefined} onOpenInvite={() => setInviteModalOpen(true)} onToggleRecording={handleToggleRecording}
                onToggleChat={() => { if (!roomSettings.allowChat && !manager) { showNotice('Chat is disabled by the host.'); return; } setIncomingChatMessage(null); closePanels(); setChatOpen(!chatOpen); }}
                onToggleParticipants={() => { closePanels(); setParticipantsOpen(!participantsOpen); }}
                onRaiseHand={handleRaiseHand} onLeave={requestLeave}
            />
            <MeetingInformation open={informationOpen} meetingCode={meetingCode || ''} joinUrl={`${meetingOrigin()}${meetingPreviewPath}`} meetingTitle={meetingTitle} onClose={() => setInformationOpen(false)} />
            <ShareScreenModal
                open={shareScreenModalOpen}
                captureUnavailableReason={captureUnavailableReason}
                canCapture={!screenSharing && !captureUnavailableReason}
                canShareActivity={manager && (!secureActivities || !!encryptedNotes)}
                onActivity={tab => { void signaling.request('setSharedActivity', { tab }).catch(() => showNotice('Could not share the activity. Try again.')); }}
                onClose={() => setShareScreenModalOpen(false)}
                onSelect={(surface, shareSound) => void startScreenShare(surface, shareSound)}
            />
            <InviteModal
                open={inviteModalOpen}
                meetingCode={meetingCode || ''}
                meetingTitle={meetingTitle}
                inviteToken={meetingInviteToken}
                onInvitationsChanged={() => setRosterRefreshTick(t => t + 1)}
                onClose={() => setInviteModalOpen(false)}
            />
            {reportOpen && <ReportProblem meetingCode={meetingCode || ''} displayName={displayName} diagnostics={collectDiagnostics} onClose={() => setReportOpen(false)} />}
            <dialog ref={leaveDialog} className="meeting-native-dialog" aria-labelledby="leave-title"
                onCancel={event => { event.preventDefault(); setLeaveOpen(false); }}
                onClick={event => { if (event.target === event.currentTarget) setLeaveOpen(false); }}>
                <div className="meeting-dialog">
                    <h2 id="leave-title">Leave the meeting?</h2>
                    <p>You can leave and let the meeting continue, or end it for everyone.</p>
                    <div className="meeting-dialog-actions">
                        <button type="button" className="btn-text" onClick={() => setLeaveOpen(false)}>Cancel</button>
                        <button type="button" className="btn-outline" onClick={() => { setLeaveOpen(false); void handleLeave(); }}>Just leave</button>
                        <button type="button" className="meeting-danger" onClick={() => { void endForEveryone(); }}>End for everyone</button>
                    </div>
                </div>
            </dialog>

            <dialog ref={recordE2eeDialog} className="meeting-native-dialog" aria-labelledby="record-e2ee-title"
                onCancel={event => { event.preventDefault(); if (!recordE2eeSwitching) setRecordE2eeOpen(false); }}
                onClick={event => { if (event.target === event.currentTarget && !recordE2eeSwitching) setRecordE2eeOpen(false); }}>
                <div className="meeting-dialog">
                    <h2 id="record-e2ee-title">Cloud recording and encryption</h2>
                    <p>This meeting uses strict post-quantum end-to-end encryption. To save recordings directly to cloud storage, the meeting must switch to standard transport encryption.</p>
                    <label className="meeting-dialog-consent">
                        <input
                            type="checkbox"
                            checked={recordE2eeConsent}
                            disabled={recordE2eeSwitching}
                            onChange={event => { setRecordE2eeConsent(event.target.checked); setRecordE2eeError(''); }}
                        />
                        <span>All participants will be notified that strict E2EE is turning off before cloud recording starts.</span>
                    </label>
                    {recordE2eeError && <p className="meeting-live-error" role="alert">{recordE2eeError}</p>}
                    <div className="meeting-dialog-actions">
                        <button type="button" className="btn-text" disabled={recordE2eeSwitching} onClick={() => setRecordE2eeOpen(false)}>Cancel</button>
                        <button type="button" className="btn-outline" disabled={recordE2eeSwitching} onClick={() => { setRecordE2eeOpen(false); void handleToggleRecording('local'); }}>Record on this device (keep E2EE)</button>
                        <button
                            type="button"
                            className="btn-primary"
                            disabled={!recordE2eeConsent || recordE2eeSwitching}
                            onClick={async () => {
                                setRecordE2eeSwitching(true);
                                setRecordE2eeError('');
                                try {
                                    await disableE2EEToRecord();
                                    setRecordE2eeOpen(false);
                                } catch (error) {
                                    setRecordE2eeError(error instanceof Error ? error.message : 'Could not change meeting encryption.');
                                } finally {
                                    setRecordE2eeSwitching(false);
                                }
                            }}
                        >
                            {recordE2eeSwitching ? 'Switching…' : 'Switch mode and allow cloud recording'}
                        </button>
                    </div>
                </div>
            </dialog>

        </div>
    );
}

function PrivateAudioPlayback({ track, outputDeviceId, onOutputError }: { track: MediaStreamTrack; outputDeviceId: string; onOutputError: () => void }) {
    const ref = useRef<HTMLAudioElement>(null);
    useEffect(() => {
        if (ref.current) ref.current.srcObject = new MediaStream([track]);
    }, [track]);
    useEffect(() => {
        const audio = ref.current as (HTMLAudioElement & { setSinkId?: (deviceId: string) => Promise<void> }) | null;
        if (!audio?.setSinkId) return;
        void audio.setSinkId(outputDeviceId || 'default').catch(onOutputError);
    }, [outputDeviceId, onOutputError, track]);
    return <audio ref={ref} className="qs-remote-audio qs-private-audio" autoPlay aria-label="Private conversation audio" />;
}
