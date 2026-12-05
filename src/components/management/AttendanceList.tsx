import { useId, useState } from 'react';
import { format } from 'date-fns';
import type { Attendance, Profile } from '../../types';
import { downloadCsv } from '../../lib/exportCsv';

const STATUS_CONFIG = {
  join: { label: 'Join', emoji: '✅', bg: 'bg-emerald-900/30', text: 'text-emerald-300', border: 'border-emerald-700' },
  not_join: { label: "Can't Join", emoji: '❌', bg: 'bg-red-900/30', text: 'text-red-300', border: 'border-red-800' },
  maybe: { label: 'Maybe', emoji: '🤔', bg: 'bg-yellow-900/30', text: 'text-yellow-300', border: 'border-yellow-800' },
};

const NON_SELECT_CONFIG = {
  label: 'Non-Select',
  emoji: '❓',
  bg: 'bg-slate-800/50',
  text: 'text-slate-400',
  border: 'border-slate-700',
};

interface AttendanceListProps {
  attendances: Attendance[];
  weekStartStr: string;
  allProfiles?: Profile[];
  profilesLoading?: boolean;
  onMemberClick?: (userId: string) => void;
}

export function AttendanceList({ attendances, weekStartStr, allProfiles, profilesLoading, onMemberClick }: AttendanceListProps) {
  const [showInactive, setShowInactive] = useState(false);
  const inactiveListId = useId();
  // Build a lookup map so we can fill in profile data for any attendance
  // row whose cached .profile is missing (e.g. stale localStorage cache).
  const profileById = new Map((allProfiles ?? []).map((p) => [p.id, p]));

  const resolve = (a: Attendance) => a.profile ?? profileById.get(a.user_id);

  // Disabled members stay viewable but are excluded from all counts/calculations.
  const isDisabledRow = (a: Attendance) =>
    (profileById.get(a.user_id)?.is_disabled ?? a.profile?.is_disabled) === true;
  const disabledAttendanceByUser = new Map(
    attendances.filter(isDisabledRow).map((a) => [a.user_id, a])
  );
  const countedAttendances = attendances.filter((a) => !isDisabledRow(a));

  const byStatus = {
    join: countedAttendances.filter((a) => a.status === 'join'),
    maybe: countedAttendances.filter((a) => a.status === 'maybe'),
    not_join: countedAttendances.filter((a) => a.status === 'not_join'),
  };

  const respondedUserIds = new Set(countedAttendances.map((a) => a.user_id));
  const nonSelectProfiles = (allProfiles ?? []).filter(
    (p) => !respondedUserIds.has(p.id) && p.is_disabled !== true
  );
  const disabledProfiles = (allProfiles ?? []).filter((p) => p.is_disabled === true);

  const weekLabel = format(new Date(weekStartStr + 'T00:00:00'), "EEEE MMM dd, yyyy");
  const totalMembers = profilesLoading ? null : ((allProfiles ?? []).filter((p) => p.is_disabled !== true).length || countedAttendances.length);

  const handleExport = () => {
    const statusLabel = (s: string) => s === 'join' ? 'Join' : s === 'not_join' ? "Can't Join" : 'Maybe';
    const rows: Record<string, unknown>[] = [
      ...countedAttendances.map((a) => {
        const p = resolve(a);
        return {
          Username: p?.username ?? '',
          'Character Name': p?.character_name ?? '',
          Class: p?.character_class ?? '',
          Status: statusLabel(a.status),
          'Set By': a.set_by_profile && a.set_by_profile.id !== p?.id ? (a.set_by_profile.username ?? '') : '',
        };
      }),
      ...nonSelectProfiles.map((p) => ({
        Username: p.username,
        'Character Name': p.character_name ?? '',
        Class: p.character_class ?? '',
        Status: 'Non-Select',
        'Set By': '',
      })),
      ...disabledProfiles.map((p) => ({
        Username: p.username,
        'Character Name': p.character_name ?? '',
        Class: p.character_class ?? '',
        Status: 'Disabled',
        'Set By': '',
      })),
    ];
    downloadCsv(rows, `attendance_${weekStartStr}.csv`);
  };

  return (
    <div className="bg-slate-900 rounded-2xl border border-slate-700 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-700 px-4 py-3">
        <h3 className="text-sm font-bold text-white sm:text-base">Attendance — {weekLabel}</h3>
        <div className="flex items-center gap-2">
          <span className="whitespace-nowrap text-sm text-slate-400">
            {countedAttendances.length}/{totalMembers ?? '…'} responses
          </span>
          <button
            onClick={handleExport}
            className="whitespace-nowrap rounded-lg border border-slate-600 bg-slate-800 px-2.5 py-1 text-xs text-slate-300 transition-colors hover:border-slate-500 hover:text-white"
            title="Export to CSV (opens in Excel)"
          >
            ⬇ Export
          </button>
        </div>
      </div>

      <div className="divide-y divide-slate-800">
        {(['join', 'maybe', 'not_join'] as const).map((status) => {
          const cfg = STATUS_CONFIG[status];
          const members = byStatus[status];
          if (members.length === 0) return null;
          return (
            <div key={status} className="p-4">
              <div className="flex items-center gap-2 mb-3">
                <span>{cfg.emoji}</span>
                <span className={`font-semibold text-sm ${cfg.text}`}>{cfg.label}</span>
                <span className="text-slate-500 text-xs">({members.length})</span>
              </div>
              <div className="space-y-2">
                {members.map((a) => {
                  const profile = resolve(a);
                  return (
                  <div
                    key={a.id}
                    className={`flex items-center gap-3 p-2 rounded-lg border ${cfg.bg} ${cfg.border} ${onMemberClick ? 'cursor-pointer hover:brightness-125 transition-all' : ''}`}
                    onClick={() => onMemberClick && onMemberClick(a.user_id)}
                  >
                    {profile?.avatar_url ? (
                      <img loading="lazy" decoding="async" src={profile.avatar_url} alt={profile.username ?? 'User avatar'} className="w-7 h-7 rounded-full shrink-0" />
                    ) : (
                      <div className="w-7 h-7 rounded-full bg-slate-700 flex items-center justify-center text-white text-xs shrink-0 font-bold">
                        {(profile?.username ?? '?').charAt(0).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="text-white text-sm font-medium truncate">
                        {profile?.character_name ?? profile?.username ?? 'Unknown'}
                      </p>
                      <p className="text-slate-400 text-xs truncate">
                        {profile?.username}
                        {profile?.character_class ? ` · ${profile.character_class}` : ''}
                      </p>
                      {a.set_by_profile && a.set_by_profile.id !== profile?.id && (
                        <p className="text-slate-400 text-xs truncate">Set by {a.set_by_profile.username}</p>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          );
        })}

        {nonSelectProfiles.length > 0 && (
          <div className="p-4">
            <div className="flex items-center gap-2 mb-3">
              <span>{NON_SELECT_CONFIG.emoji}</span>
              <span className={`font-semibold text-sm ${NON_SELECT_CONFIG.text}`}>{NON_SELECT_CONFIG.label}</span>
              <span className="text-slate-500 text-xs">({nonSelectProfiles.length})</span>
            </div>
            <div className="space-y-2">
              {nonSelectProfiles.map((p) => (
                <div
                  key={p.id}
                  className={`flex items-center gap-3 p-2 rounded-lg border ${NON_SELECT_CONFIG.bg} ${NON_SELECT_CONFIG.border} ${onMemberClick ? 'cursor-pointer hover:brightness-125 transition-all' : ''}`}
                  onClick={() => onMemberClick && onMemberClick(p.id)}
                >
                  {p.avatar_url ? (
                    <img loading="lazy" decoding="async" src={p.avatar_url} alt={p.username ?? 'User avatar'} className="w-7 h-7 rounded-full shrink-0" />
                  ) : (
                    <div className="w-7 h-7 rounded-full bg-slate-700 flex items-center justify-center text-white text-xs shrink-0 font-bold">
                      {(p.username ?? '?').charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-white text-sm font-medium truncate">
                      {p.character_name ?? p.username ?? 'Unknown'}
                    </p>
                    <p className="text-slate-400 text-xs truncate">
                      {p.username}
                      {p.character_class ? ` · ${p.character_class}` : ''}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {disabledProfiles.length > 0 && (
          <div className="px-4 py-3">
            <button
              type="button"
              aria-expanded={showInactive}
              aria-controls={inactiveListId}
              onClick={() => setShowInactive((open) => !open)}
              className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-semibold text-slate-300 hover:bg-slate-800/70 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 motion-safe:transition-colors"
            >
              <span>Inactive players</span>
              <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs tabular-nums text-slate-300">
                {disabledProfiles.length}
              </span>
              <svg
                aria-hidden="true"
                viewBox="0 0 20 20"
                fill="none"
                className={`ml-auto size-5 shrink-0 text-slate-400 motion-safe:transition-transform ${showInactive ? 'rotate-180' : ''}`}
              >
                <path d="m5 7.5 5 5 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <div id={inactiveListId} hidden={!showInactive} className="mt-2 space-y-2 px-1 pb-1">
              {showInactive && disabledProfiles.map((p) => {
                const att = disabledAttendanceByUser.get(p.id);
                return (
                  <div
                    key={p.id}
                    className={`flex items-center gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-2 ${onMemberClick ? 'cursor-pointer transition-colors hover:bg-slate-800/70' : ''}`}
                    onClick={() => onMemberClick && onMemberClick(p.id)}
                  >
                    {p.avatar_url ? (
                      <img loading="lazy" decoding="async" src={p.avatar_url} alt={p.username ?? 'User avatar'} className="w-7 h-7 rounded-full shrink-0 grayscale" />
                    ) : (
                      <div className="w-7 h-7 rounded-full bg-slate-800 flex items-center justify-center text-slate-500 text-xs shrink-0 font-bold">
                        {(p.username ?? '?').charAt(0).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="text-slate-300 text-sm font-medium truncate">
                        {p.character_name ?? p.username ?? 'Unknown'}
                      </p>
                      <p className="text-slate-400 text-xs truncate">
                        {p.username}
                        {p.character_class ? ` · ${p.character_class}` : ''}
                        {att ? ` · last response: ${att.status}` : ''}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {countedAttendances.length === 0 && nonSelectProfiles.length === 0 && (
          <div className="p-8 text-center text-slate-500">No responses yet for this week.</div>
        )}
      </div>
    </div>
  );
}
