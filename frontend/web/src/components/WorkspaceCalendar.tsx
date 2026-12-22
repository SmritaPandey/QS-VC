import { meetingOrigin } from '../lib/meeting-origin';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import ActionContents from './ActionContents';
import CancelScheduledMeeting from './CancelScheduledMeeting';
import { downloadICS, openGoogleCalendar, openOutlookCalendar, type CalendarEvent } from '../lib/calendar-integration';
import { MEETING_FORMAT_ORDER, MEETING_FORMAT_SPECS, roomFormat } from '../lib/meeting-formats';
import { describeSecurityMode, securityModeFromE2EE } from '../lib/meeting-security';
import type { MeetingKind } from './MeetingSetupDialog';

export interface WorkspaceCalendarMeeting {
    id: string;
    meetingCode: string;
    title: string;
    type?: string;
    meetingKind?: MeetingKind;
    e2eeRequired?: boolean;
    status: string;
    scheduledStart?: string;
    scheduledEnd?: string;
    createdAt: string;
    isHost?: boolean;
    canCancel?: boolean;
    canEnd?: boolean;
    previewPath?: string;
    inviteToken?: string;
}

type OrganizerMode = 'week' | 'day' | 'month';

function dateKey(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function mondayOf(date: Date): Date {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    return new Date(start.getFullYear(), start.getMonth(), start.getDate() - (start.getDay() + 6) % 7);
}

function moveDay(date: Date, delta: number): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
}

function meetingKindOf(meeting: WorkspaceCalendarMeeting): MeetingKind {
    if (meeting.meetingKind) return meeting.meetingKind;
    if (meeting.type === 'instant' && !meeting.scheduledStart) return 'instant';
    return roomFormat({ meetingKind: meeting.meetingKind, webinar: false });
}

function statusLabel(status: string): string {
    if (status === 'active') return 'In progress';
    if (status === 'ended') return 'Ended';
    if (status === 'cancelled') return 'Cancelled';
    if (status === 'expired') return 'Invitation expired';
    return 'Scheduled';
}

function joinHrefFor(meeting: WorkspaceCalendarMeeting): string {
    if (meeting.previewPath) return meeting.previewPath;
    const base = `/meeting/${encodeURIComponent(meeting.meetingCode)}/preview`;
    return meeting.inviteToken ? `${base}?invite=${encodeURIComponent(meeting.inviteToken)}` : base;
}

function toCalendarEvent(meeting: WorkspaceCalendarMeeting): CalendarEvent {
    const startMs = Date.parse(meeting.scheduledStart || meeting.createdAt) || Date.now();
    const endMs = meeting.scheduledEnd ? Date.parse(meeting.scheduledEnd) : startMs + 60 * 60_000;
    const origin = typeof window !== 'undefined' ? meetingOrigin() : '';
    const meetingUrl = `${origin}${joinHrefFor(meeting)}`;
    const kind = meetingKindOf(meeting);
    const spec = MEETING_FORMAT_SPECS[kind];
    return {
        meetingCode: meeting.meetingCode,
        title: meeting.title || spec.label,
        description: `${spec.label} (${spec.deliveryEngine})`,
        attendees: [],
        startTime: new Date(startMs),
        endTime: new Date(Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 60 * 60_000),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        location: 'QS-VC Online',
        meetingUrl,
        reminders: [{ minutes: 10, method: 'popup' }],
        isPrivate: meeting.e2eeRequired !== false,
    };
}

const DAY_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

interface WorkspaceCalendarProps {
    meetings: WorkspaceCalendarMeeting[];
    selected: Date;
    onSelectDate: (day: Date) => void;
    loading: boolean;
    error: string;
    offset: number;
    hasMore: boolean;
    onLoadMore: () => void;
    organisationView: boolean;
    onRefresh: () => void;
    onExpired: () => void;
}

export default function WorkspaceCalendar({
    meetings,
    selected,
    onSelectDate,
    loading,
    error,
    offset,
    hasMore,
    onLoadMore,
    organisationView,
    onRefresh,
    onExpired,
}: WorkspaceCalendarProps) {
    const [mode, setMode] = useState<OrganizerMode>('week');
    const [kindFilter, setKindFilter] = useState<MeetingKind | 'all'>('all');
    const [activeMeeting, setActiveMeeting] = useState<WorkspaceCalendarMeeting | null>(null);
    const [copiedCode, setCopiedCode] = useState<string>('');
    const [expandedDays, setExpandedDays] = useState<Record<string, boolean>>({});

    const selectedKey = dateKey(selected);
    const todayKey = dateKey(new Date());
    const weekStart = mondayOf(selected);

    const filteredMeetings = useMemo(() => {
        if (kindFilter === 'all') return meetings;
        return meetings.filter(m => meetingKindOf(m) === kindFilter);
    }, [meetings, kindFilter]);

    const meetingsByDay = useMemo(() => {
        const grouped = new Map<string, WorkspaceCalendarMeeting[]>();
        for (const meeting of filteredMeetings) {
            const rawDate = meeting.scheduledStart || meeting.createdAt;
            if (!rawDate) continue;
            const key = dateKey(new Date(rawDate));
            const bucket = grouped.get(key) || [];
            bucket.push(meeting);
            grouped.set(key, bucket);
        }
        for (const [, list] of grouped) {
            list.sort((a, b) => (a.scheduledStart || a.createdAt).localeCompare(b.scheduledStart || b.createdAt));
        }
        return grouped;
    }, [filteredMeetings]);

    const dayMeetings = useMemo(() => {
        return filteredMeetings.filter(m => {
            if (m.scheduledStart) return dateKey(new Date(m.scheduledStart)) === selectedKey;
            return selectedKey === todayKey;
        }).sort((a, b) => (a.scheduledStart || a.createdAt).localeCompare(b.scheduledStart || b.createdAt));
    }, [filteredMeetings, selectedKey, todayKey]);

    const monthCells = useMemo(() => {
        const firstOfMonth = new Date(selected.getFullYear(), selected.getMonth(), 1);
        const gridStart = mondayOf(firstOfMonth);
        return Array.from({ length: 42 }, (_, idx) => {
            const cellDate = moveDay(gridStart, idx);
            return {
                date: cellDate,
                key: dateKey(cellDate),
                inCurrentMonth: cellDate.getMonth() === selected.getMonth(),
            };
        });
    }, [selected]);

    const shiftWindow = (dir: -1 | 1) => {
        if (mode === 'month') {
            onSelectDate(new Date(selected.getFullYear(), selected.getMonth() + dir, 1));
        } else if (mode === 'week') {
            onSelectDate(moveDay(selected, dir * 7));
        } else {
            onSelectDate(moveDay(selected, dir));
        }
    };

    const copyMeetingLink = async (meeting: WorkspaceCalendarMeeting) => {
        const fullUrl = `${meetingOrigin()}${joinHrefFor(meeting)}`;
        try {
            await navigator.clipboard.writeText(fullUrl);
            setCopiedCode(meeting.meetingCode);
            setTimeout(() => setCopiedCode(current => (current === meeting.meetingCode ? '' : current)), 2000);
        } catch {
            // Fallback silent: user still has Join button
        }
    };

    const headingLabel = mode === 'month'
        ? selected.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
        : mode === 'week'
            ? `${weekStart.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${moveDay(weekStart, 6).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
            : selected.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

    const renderMeetingRow = (meeting: WorkspaceCalendarMeeting) => {
        const kind = meetingKindOf(meeting);
        const spec = MEETING_FORMAT_SPECS[kind];
        const sec = describeSecurityMode(securityModeFromE2EE(meeting.e2eeRequired !== false));
        const isSelected = activeMeeting?.id === meeting.id;
        return (
            <article
                className={`workspace-meeting-row${isSelected ? ' is-selected-event' : ''}`}
                data-status={meeting.status}
                data-kind={kind}
                key={meeting.id}
            >
                <time dateTime={meeting.scheduledStart || meeting.createdAt}>
                    {new Date(meeting.scheduledStart || meeting.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </time>
                <div>
                    <button
                        type="button"
                        className="workspace-event-title-btn"
                        onClick={() => setActiveMeeting(current => (current?.id === meeting.id ? null : meeting))}
                    >
                        <span>{meeting.title || 'Untitled meeting'}</span>
                    </button>
                    <p className="workspace-event-meta-line">
                        <span className={`workspace-kind-chip is-${kind}`}>
                            <span className="mi" aria-hidden="true">{spec.icon}</span>
                            {spec.shortLabel}
                        </span>
                        <span className="workspace-code">{meeting.meetingCode}</span>
                        <span className="workspace-status">{statusLabel(meeting.status)}</span>
                        <span className="workspace-sec-chip">{sec.shortLabel}</span>
                        {meeting.isHost && (
                            <span className="workspace-host-badge">
                                <span className="mi" aria-hidden="true">shield_person</span>You host
                            </span>
                        )}
                    </p>
                </div>
                <div className="workspace-row-actions">
                    <button
                        type="button"
                        className="workspace-row-join workspace-row-secondary"
                        aria-expanded={isSelected}
                        onClick={() => setActiveMeeting(current => (current?.id === meeting.id ? null : meeting))}
                    >
                        {isSelected ? 'Hide details' : 'Calendar & details'}
                    </button>
                    {meeting.isHost && !meeting.previewPath && (
                        <Link className="workspace-row-join workspace-row-secondary" to={`/recordings/${encodeURIComponent(meeting.meetingCode)}`}>
                            Recordings
                        </Link>
                    )}
                    {!meeting.previewPath && (meeting.status === 'active'
                        ? (meeting.canEnd ?? meeting.isHost)
                        : meeting.status === 'waiting' && (meeting.scheduledStart ? meeting.canCancel : (meeting.canEnd ?? meeting.isHost))) && (
                        <CancelScheduledMeeting
                            id={meeting.id}
                            title={meeting.title || 'this meeting'}
                            meetingCode={meeting.meetingCode}
                            instant={!meeting.scheduledStart}
                            active={meeting.status === 'active'}
                            onExpired={onExpired}
                            onCancelled={() => {
                                setActiveMeeting(null);
                                onRefresh();
                            }}
                        />
                    )}
                    {meeting.status !== 'ended' && meeting.status !== 'cancelled' && meeting.status !== 'expired' && (
                        <Link
                            className="workspace-row-join qsvc-action"
                            state={meeting.previewPath ? { title: meeting.title } : undefined}
                            to={joinHrefFor(meeting)}
                        >
                            <ActionContents>Join</ActionContents>
                        </Link>
                    )}
                </div>
            </article>
        );
    };

    return (
        <div id="workspace-view-panel" role="tabpanel" aria-labelledby="tab-day" className="organizer-shell">
            <div className="workspace-day-heading organizer-toolbar">
                <div>
                    <h2>{headingLabel}</h2>
                    <p>{organisationView ? 'Meetings in your organisation' : 'Organise, schedule & join across all 5 QS-VC meeting formats'}</p>
                </div>
                <div className="organizer-controls">
                    <div className="organizer-mode-switch" role="group" aria-label="Calendar layout view">
                        {([
                            ['day', 'Day', 'view_day'],
                            ['week', 'Week', 'view_week'],
                            ['month', 'Month', 'calendar_month'],
                        ] as const).map(([key, label, icon]) => (
                            <button
                                key={key}
                                type="button"
                                aria-pressed={mode === key}
                                className={mode === key ? 'is-active' : undefined}
                                onClick={() => setMode(key)}
                            >
                                <span className="mi" aria-hidden="true">{icon}</span>
                                <span>{label}</span>
                            </button>
                        ))}
                    </div>
                    <div className="workspace-date-actions">
                        <button type="button" aria-label="Previous" onClick={() => shiftWindow(-1)}>
                            <span className="mi" aria-hidden="true">chevron_left</span>
                        </button>
                        <button type="button" onClick={() => onSelectDate(new Date(new Date().setHours(0, 0, 0, 0)))}>Today</button>
                        <button type="button" aria-label="Next" onClick={() => shiftWindow(1)}>
                            <span className="mi" aria-hidden="true">chevron_right</span>
                        </button>
                        <label className="workspace-date-picker">
                            <span className="workspace-sr">Choose a date</span>
                            <input
                                type="date"
                                value={selectedKey}
                                onChange={event => {
                                    const parts = event.target.value.split('-').map(Number);
                                    if (parts.length === 3 && parts.every(Boolean)) {
                                        onSelectDate(new Date(parts[0], parts[1] - 1, parts[2]));
                                    }
                                }}
                            />
                        </label>
                    </div>
                </div>
            </div>

            <div className="organizer-kind-filter" role="group" aria-label="Filter calendar by meeting type">
                <button
                    type="button"
                    className={`organizer-kind-pill${kindFilter === 'all' ? ' is-selected' : ''}`}
                    onClick={() => setKindFilter('all')}
                >
                    All formats
                </button>
                {MEETING_FORMAT_ORDER.map(kind => {
                    const spec = MEETING_FORMAT_SPECS[kind];
                    return (
                        <button
                            key={kind}
                            type="button"
                            className={`organizer-kind-pill is-${kind}${kindFilter === kind ? ' is-selected' : ''}`}
                            onClick={() => setKindFilter(kind)}
                        >
                            <span className="mi" aria-hidden="true">{spec.icon}</span>
                            <span>{spec.shortLabel}</span>
                        </button>
                    );
                })}
            </div>

            {mode === 'day' && (
                <>
                    <div className="workspace-week" aria-label="Choose meeting day">
                        <button type="button" className="workspace-week-arrow" aria-label="Previous week" onClick={() => onSelectDate(moveDay(selected, -7))}>
                            <span className="mi" aria-hidden="true">chevron_left</span>
                        </button>
                        <div className="workspace-days">
                            {Array.from({ length: 7 }, (_, index) => {
                                const day = moveDay(weekStart, index);
                                const key = dateKey(day);
                                const count = (meetingsByDay.get(key) || []).length;
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        aria-label={day.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
                                        aria-pressed={key === selectedKey}
                                        onClick={() => onSelectDate(day)}
                                    >
                                        <span>{day.toLocaleDateString(undefined, { weekday: 'short' })}</span>
                                        <span>{day.getDate()}</span>
                                        <i aria-hidden="true" data-today={key === todayKey} />
                                        {count > 0 && <small className="organizer-day-count">{count}</small>}
                                    </button>
                                );
                            })}
                        </div>
                        <button type="button" className="workspace-week-arrow" aria-label="Next week" onClick={() => onSelectDate(moveDay(selected, 7))}>
                            <span className="mi" aria-hidden="true">chevron_right</span>
                        </button>
                    </div>
                    <div className="organizer-day-timeline" aria-label="Hourly day timeline">
                        {DAY_HOURS.map(hour => {
                            const hourStr = `${String(hour).padStart(2, '0')}:00`;
                            const slotMeetings = dayMeetings.filter(m => {
                                const dt = new Date(m.scheduledStart || m.createdAt);
                                return dt.getHours() === hour;
                            });
                            return (
                                <div key={hour} className="organizer-hour-row">
                                    <span className="organizer-hour-label">{hourStr}</span>
                                    <div className="organizer-hour-slot">
                                        {slotMeetings.map(m => {
                                            const kind = meetingKindOf(m);
                                            const spec = MEETING_FORMAT_SPECS[kind];
                                            return (
                                                <button
                                                    key={m.id}
                                                    type="button"
                                                    className={`organizer-event-pill is-${kind}${activeMeeting?.id === m.id ? ' is-selected' : ''}`}
                                                    onClick={() => setActiveMeeting(m)}
                                                >
                                                    <span className="organizer-event-pill-time">
                                                        {new Date(m.scheduledStart || m.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                                                    </span>
                                                    <strong className="organizer-event-pill-title">{m.title || spec.label}</strong>
                                                    <span className="organizer-event-pill-kind">{spec.shortLabel} · {spec.deliveryEngine}</span>
                                                </button>
                                            );
                                        })}
                                        <Link className="organizer-hour-add" to={`/schedule?date=${selectedKey}&time=${hourStr}`}>
                                            <span className="mi" aria-hidden="true">add</span>
                                            <span>Schedule {hourStr}</span>
                                        </Link>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </>
            )}

            {mode === 'week' && (
                <div className="organizer-week-grid" aria-label="Week planner grid">
                    {Array.from({ length: 7 }, (_, index) => {
                        const day = moveDay(weekStart, index);
                        const key = dateKey(day);
                        const list = meetingsByDay.get(key) || [];
                        const isSelected = key === selectedKey;
                        const isToday = key === todayKey;
                        const isExpanded = Boolean(expandedDays[key]);
                        const visibleList = isExpanded ? list : list.slice(0, 4);
                        return (
                            <section
                                key={key}
                                className={`organizer-week-col${isSelected ? ' is-selected' : ''}${isToday ? ' is-today' : ''}`}
                                aria-label={day.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}
                            >
                                <header className="organizer-week-col-head">
                                    <button type="button" onClick={() => onSelectDate(day)}>
                                        <span>{day.toLocaleDateString(undefined, { weekday: 'short' })}</span>
                                        <strong>{day.getDate()}</strong>
                                    </button>
                                    <Link
                                        className="organizer-slot-add"
                                        to={`/schedule?date=${key}&time=10:00`}
                                        aria-label={`Schedule on ${day.toLocaleDateString()}`}
                                        title="Schedule in this day"
                                    >
                                        <span className="mi" aria-hidden="true">add</span>
                                    </Link>
                                </header>
                                <div className="organizer-week-col-body">
                                    {list.length === 0 ? (
                                        <Link className="organizer-empty-slot" to={`/schedule?date=${key}&time=10:00`}>
                                            + Open slot
                                        </Link>
                                    ) : (
                                        <>
                                            {visibleList.map(meeting => {
                                                const kind = meetingKindOf(meeting);
                                                const spec = MEETING_FORMAT_SPECS[kind];
                                                return (
                                                    <button
                                                        key={meeting.id}
                                                        type="button"
                                                        className={`organizer-event-pill is-${kind}${activeMeeting?.id === meeting.id ? ' is-selected' : ''}`}
                                                        onClick={() => {
                                                            onSelectDate(day);
                                                            setActiveMeeting(meeting);
                                                        }}
                                                    >
                                                        <span className="organizer-event-pill-time">
                                                            {new Date(meeting.scheduledStart || meeting.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                                                        </span>
                                                        <strong className="organizer-event-pill-title">{meeting.title || spec.label}</strong>
                                                        <span className="organizer-event-pill-kind">{spec.shortLabel}</span>
                                                    </button>
                                                );
                                            })}
                                            {list.length > 4 && (
                                                <button
                                                    type="button"
                                                    className="organizer-week-more"
                                                    onClick={() => {
                                                        onSelectDate(day);
                                                        setExpandedDays(prev => ({ ...prev, [key]: !isExpanded }));
                                                    }}
                                                >
                                                    {isExpanded ? 'Show fewer' : `+${list.length - 4} more`}
                                                </button>
                                            )}
                                        </>
                                    )}
                                </div>
                            </section>
                        );
                    })}
                </div>
            )}

            {mode === 'month' && (
                <div className="organizer-month-grid" role="grid" aria-label="Monthly calendar">
                    {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(dayName => (
                        <div key={dayName} className="organizer-month-weekday">{dayName}</div>
                    ))}
                    {monthCells.map(cell => {
                        const list = meetingsByDay.get(cell.key) || [];
                        const isSelected = cell.key === selectedKey;
                        const isToday = cell.key === todayKey;
                        return (
                            <div
                                key={cell.key}
                                className={`organizer-month-cell${cell.inCurrentMonth ? '' : ' is-outside'}${isSelected ? ' is-selected' : ''}${isToday ? ' is-today' : ''}`}
                            >
                                <div className="organizer-month-cell-head">
                                    <button type="button" className="organizer-month-day-btn" onClick={() => onSelectDate(cell.date)}>
                                        {cell.date.getDate()}
                                    </button>
                                    <Link className="organizer-slot-add" to={`/schedule?date=${cell.key}&time=10:00`} aria-label={`Schedule on ${cell.key}`}>
                                        <span className="mi" aria-hidden="true">add</span>
                                    </Link>
                                </div>
                                <div className="organizer-month-events">
                                    {list.slice(0, 3).map(meeting => {
                                        const kind = meetingKindOf(meeting);
                                        return (
                                            <button
                                                key={meeting.id}
                                                type="button"
                                                className={`organizer-month-chip is-${kind}`}
                                                onClick={() => {
                                                    onSelectDate(cell.date);
                                                    setActiveMeeting(meeting);
                                                }}
                                            >
                                                {meeting.title || MEETING_FORMAT_SPECS[kind].shortLabel}
                                            </button>
                                        );
                                    })}
                                    {list.length > 3 && <span className="organizer-month-more">+{list.length - 3} more</span>}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {activeMeeting && (() => {
                const kind = meetingKindOf(activeMeeting);
                const spec = MEETING_FORMAT_SPECS[kind];
                const sec = describeSecurityMode(securityModeFromE2EE(activeMeeting.e2eeRequired !== false));
                const calEvent = toCalendarEvent(activeMeeting);
                return (
                    <aside className="organizer-detail-drawer" aria-label="Selected meeting organizer details">
                        <div className="organizer-detail-header">
                            <div className="organizer-detail-badges">
                                <span className={`workspace-kind-chip is-${kind}`}>
                                    <span className="mi" aria-hidden="true">{spec.icon}</span>
                                    {spec.label}
                                </span>
                                <span className="workspace-sec-chip">{sec.label}</span>
                                <span className="workspace-status">{statusLabel(activeMeeting.status)}</span>
                            </div>
                            <button type="button" className="organizer-detail-close" aria-label="Close details" onClick={() => setActiveMeeting(null)}>
                                <span className="mi" aria-hidden="true">close</span>
                            </button>
                        </div>
                        <h3>{activeMeeting.title || 'Untitled meeting'}</h3>
                        <p className="organizer-detail-meta">
                            <span>{new Date(activeMeeting.scheduledStart || activeMeeting.createdAt).toLocaleString()}</span>
                            <span>Code: <code>{activeMeeting.meetingCode}</code></span>
                            <span>Delivery: {spec.deliveryEngine}</span>
                            <span>Speakers: {spec.whoSpeaks}</span>
                        </p>
                        <div className="organizer-detail-actions">
                            {activeMeeting.status !== 'ended' && activeMeeting.status !== 'cancelled' && activeMeeting.status !== 'expired' && (
                                <Link className="qsvc-action" to={joinHrefFor(activeMeeting)}>
                                    <ActionContents><span className="mi" aria-hidden="true">video_call</span>Join meeting</ActionContents>
                                </Link>
                            )}
                            <button type="button" className="workspace-row-join workspace-row-secondary" onClick={() => void copyMeetingLink(activeMeeting)}>
                                <span className="mi" aria-hidden="true">{copiedCode === activeMeeting.meetingCode ? 'check' : 'content_copy'}</span>
                                <span>{copiedCode === activeMeeting.meetingCode ? 'Copied link' : 'Copy invite link'}</span>
                            </button>
                            <button type="button" className="workspace-row-join workspace-row-secondary" onClick={() => openGoogleCalendar(calEvent)}>
                                <span className="mi" aria-hidden="true">event</span>
                                <span>Google Calendar</span>
                            </button>
                            <button type="button" className="workspace-row-join workspace-row-secondary" onClick={() => openOutlookCalendar(calEvent)}>
                                <span className="mi" aria-hidden="true">calendar_month</span>
                                <span>Outlook</span>
                            </button>
                            <button type="button" className="workspace-row-join workspace-row-secondary" onClick={() => downloadICS(calEvent)}>
                                <span className="mi" aria-hidden="true">download</span>
                                <span>Download .ics</span>
                            </button>
                        </div>
                    </aside>
                );
            })()}

            <section className="workspace-schedule" aria-label="Meetings for the selected date" aria-busy={loading}>
                <header className="organizer-agenda-heading">
                    <h3>{selected.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })} agenda</h3>
                    <Link className="organizer-agenda-add" to={`/schedule?date=${selectedKey}&time=10:00`}>
                        <span className="mi" aria-hidden="true">add</span>
                        <span>Schedule meeting</span>
                    </Link>
                </header>
                {loading && !offset ? (
                    <div className="workspace-state" role="status">
                        <span className="mi" aria-hidden="true">calendar_month</span>
                        <h2>Loading meetings…</h2>
                        <p>Your schedule will appear here.</p>
                    </div>
                ) : error ? (
                    <div className="workspace-state" role="alert">
                        <span className="mi" aria-hidden="true">cloud_off</span>
                        <h2>Meetings aren’t available right now</h2>
                        <p>{error}</p>
                        <button type="button" className="qsvc-action qsvc-action--secondary" onClick={onRefresh}>
                            <ActionContents>Try again</ActionContents>
                        </button>
                    </div>
                ) : !dayMeetings.length ? (
                    <div className="workspace-state">
                        <div className="workspace-empty-calendar" aria-hidden="true">
                            <span className="mi">event_available</span>
                            <i />
                        </div>
                        <h2>No meetings on this day</h2>
                        <p>Click any time slot or schedule a Team, Conference, Town hall or Webinar session.</p>
                        <Link className="qsvc-action" to={`/schedule?date=${selectedKey}&time=10:00`}>
                            <ActionContents><span className="mi" aria-hidden="true">add</span>Schedule a meeting</ActionContents>
                        </Link>
                    </div>
                ) : (
                    <>
                        <div className="workspace-list" key={selectedKey}>
                            {dayMeetings.map(renderMeetingRow)}
                        </div>
                        {hasMore && (
                            <button
                                type="button"
                                className="workspace-load-more qsvc-action qsvc-action--secondary"
                                disabled={loading}
                                onClick={onLoadMore}
                            >
                                <ActionContents>{loading ? 'Loading…' : 'Load more meetings'}</ActionContents>
                            </button>
                        )}
                    </>
                )}
            </section>
        </div>
    );
}
