import { WeekControls } from '../ui/WeekControls';
import { useState, useCallback, useMemo, useRef } from 'react';
import { format, addWeeks } from 'date-fns';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  defaultDropAnimationSideEffects,
  type DragStartEvent,
  type DragEndEvent,
  type DropAnimation,
} from '@dnd-kit/core';
import { useDroppable } from '@dnd-kit/core';
import { useAttendance } from '../../hooks/useAttendance';
import { useWarSetup, type WarSlot, type WarSlotChange } from '../../hooks/useWarSetup';
import { useAllProfiles } from '../../hooks/useAllProfiles';
import { MemberCard } from './MemberCard';
import { GroupBoard, SubstituteBoard } from './GroupBoard';
import type { Profile, WarPartyMember } from '../../types';
import { MAX_ACTIVE_MEMBERS, MAX_SUBSTITUTE_MEMBERS, MAX_PARTIES_PER_GROUP, MAX_MEMBERS_PER_PARTY } from '../../types';
import { useClassCatalog } from '../../contexts/ClassCatalogContext';
import { downloadCsv } from '../../lib/exportCsv';
import { TitleManagerModal } from '../titles/TitleManagerModal';
import { MotWNominationModal } from '../motw/MotWNominationModal';
import { hasLegacyWarDraft } from '../../lib/syncEngine';

interface ManagementPageProps {
  userId: string;
  canEdit: boolean;
}

interface ActiveDragData {
  id: string;
  profile: Profile;
  origin:
    | { type: 'available' }
    | { type: 'party'; partyId: string; position: number }
    | { type: 'substitute'; position: number };
}

export function ManagementPage({ userId, canEdit }: ManagementPageProps) {
  const [weekOffset, setWeekOffset] = useState(0);
  const targetWeek = weekOffset === 0 ? undefined : addWeeks(new Date(), weekOffset);

  const { weekAttendances, currentWeekStart, loading: responsesLoading } = useAttendance(userId, targetWeek);
  const war = useWarSetup(targetWeek, undefined, undefined, true, true);
  const { profiles: allProfiles, loading: profilesLoading } = useAllProfiles();
  const { getClassColor } = useClassCatalog();

  const [activeDrag, setActiveDrag] = useState<ActiveDragData | null>(null);
  const [swappingPartyId, setSwappingPartyId] = useState<string | null>(null);
  const warSetupRef = useRef<HTMLDivElement>(null);
  const [titleManagerOpen, setTitleManagerOpen] = useState(false);
  const [motwOpen, setMotwOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [legacyDraft] = useState(hasLegacyWarDraft);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ setupId: string; changes: WarSlotChange[] } | null>(null);
  const saveInFlight = useRef(false);
  const waitingForBoard = war.loading || (Boolean(war.data) && (responsesLoading || profilesLoading));
  const canEditBoard = canEdit && !waitingForBoard && !saving && !war.data?.incomplete;

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
    // Touch sensor with delay/tolerance makes drag easier and avoids scroll conflict on phones.
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } })
  );

  const weekLabel = format(currentWeekStart, "EEEE MMM dd, yyyy");

  // Members who said join/maybe and are not yet assigned to any slot
  const assignedUserIds = new Set<string>();
  if (war.data) {
    if (Array.isArray(war.data.groups)) {
      war.data.groups.forEach((g) =>
        (Array.isArray(g.parties) ? g.parties : []).forEach((p) =>
          (Array.isArray(p.members) ? p.members : []).forEach((m) => assignedUserIds.add(m.user_id))
        )
      );
    }
    if (Array.isArray(war.data.substitutes)) {
      war.data.substitutes.forEach((s) => assignedUserIds.add(s.user_id));
    }
  }

  // Fallback for cache rows that predate the joined-profile format.
  const profileById = useMemo(
    () => new Map(allProfiles.map((p) => [p.id, p])),
    [allProfiles]
  );

  // Disabled members are excluded from war building: they never appear as
  // available, non-select, or assignable members (but remain on the roster).
  const availableMembers = weekAttendances
    .filter((a) => (a.status === 'join' || a.status === 'maybe') && !assignedUserIds.has(a.user_id))
    .map((a) => profileById.get(a.user_id) ?? a.profile)
    .filter((p): p is Profile => !!p && p.is_disabled !== true);

  const respondedUserIds = new Set(weekAttendances.map((a) => a.user_id));
  const nonSelectProfiles = allProfiles.filter(
    (p) =>
      !respondedUserIds.has(p.id) &&
      !assignedUserIds.has(p.id) &&
      p.is_disabled !== true
  );

  const maybeUserIds = new Set(
    weekAttendances
      .filter((a) => {
        if (a.status !== 'maybe') return false;
        const p = profileById.get(a.user_id) ?? a.profile;
        return p?.is_disabled !== true;
      })
      .map((a) => a.user_id)
  );

  const activeAssignedCount = war.data
    ? war.data.groups.reduce((sum, g) => sum + g.parties.reduce((s, p) => s + p.members.length, 0), 0)
    : 0;

  // Groups sorted by group_number — the single source of truth for display
  // order and for the global (sequential) party numbering. Using the sorted
  // index (instead of group_number - 1) keeps Party 1..N sequential even
  // after a middle group is deleted (e.g. groups 1,3 → offsets 0,5).
  const sortedGroups = useMemo(() => {
    if (!war.data) return [];
    return [...war.data.groups].sort((a, b) => a.group.group_number - b.group.group_number);
  }, [war.data]);

  const partyOffsetByGroupId = useMemo(() => {
    const map = new Map<string, number>();
    sortedGroups.forEach((g, idx) => map.set(g.group.id, idx * MAX_PARTIES_PER_GROUP));
    return map;
  }, [sortedGroups]);

  // Class distribution across all assigned members (parties + substitutes)
  const classDistribution = useMemo(() => {
    if (!war.data) return [];
    const counts = new Map<string, number>();

    const groups = Array.isArray(war.data.groups) ? war.data.groups : [];
    const allMembers: WarPartyMember[] = [];

    for (const g of groups) {
      for (const p of Array.isArray(g.parties) ? g.parties : []) {
        for (const m of Array.isArray(p.members) ? p.members : []) {
          if (m) allMembers.push(m);
        }
      }
    }

    for (const m of allMembers) {
      const cls = m.profile?.character_class ?? 'Unknown';
      counts.set(cls, (counts.get(cls) ?? 0) + 1);
    }

    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([cls, count]) => ({ cls, count }));
  }, [war.data]);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    if (!canEdit) return;
    setSwappingPartyId(null);
    const { active } = event;
    setActiveDrag({
      id: active.id as string,
      profile: active.data.current?.profile as Profile,
      origin: active.data.current?.origin,
    });
  }, [canEdit]);

  const assignedMembers = war.data
    ? [...war.data.groups.flatMap((group) => group.parties.flatMap((party) => party.members)), ...war.data.substitutes]
    : [];

  function changesForSlot(slot: WarSlot, nextUserId: string | null): WarSlotChange {
    return {
      party_id: slot.party_id,
      position: slot.position,
      expected_user_ids: assignedMembers.filter((member) =>
        member.party_id === slot.party_id && member.position === slot.position
      ).map((member) => member.user_id),
      next_user_id: nextUserId,
    };
  }

  async function saveSlots(setupId: string, changes: WarSlotChange[], allowReplace = false) {
    if (!canEditBoard || saveInFlight.current || war.data?.setup.id !== setupId) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaveMessage(null);
    setConfirmation(null);
    const knownProfiles = new Map(profileById);
    for (const { profile } of assignedMembers) {
      if (profile) knownProfiles.set(profile.id, profile);
    }
    for (const response of weekAttendances) {
      if (response.profile && !knownProfiles.has(response.user_id)) {
        knownProfiles.set(response.user_id, response.profile);
      }
    }

    try {
      const result = await war.editSlots(setupId, changes, knownProfiles);
      if (result.status === 'saved') return;

      const target = changes.at(-1);
      if (allowReplace && target && result.party_id === target.party_id && result.position === target.position) {
        const source = changes.length === 2 ? changes[0] : undefined;
        const updatedTarget = { ...target, expected_user_ids: result.user_ids };
        if (result.user_ids.length > 0) {
          const nextChanges = source ? [{ ...source, next_user_id: null }, updatedTarget] : [updatedTarget];
          setConfirmation({ setupId, changes: nextChanges });
          return;
        }
        setSaveMessage('This slot changed and is now empty. The board was refreshed. You can try again.');
      } else {
        setSaveMessage('The board changed while you were editing. Check the latest positions and try again.');
      }
      await war.refresh();
    } catch (error) {
      setSaveMessage(error instanceof Error ? error.message : 'Could not confirm this change. Check the refreshed board.');
      await war.refresh();
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDrag(null);
    if (!canEditBoard || !war.data || !event.over) return;
    const drag = event.active.data.current as ActiveDragData | undefined;
    const drop = event.over.data.current as
      | { type: 'party'; partyId: string; position: number }
      | { type: 'substitute'; position: number }
      | { type: 'available' }
      | undefined;
    if (!drag?.profile || !drop) return;
    const setupId = war.data.setup.id;
    const member = assignedMembers.find((row) => row.user_id === drag.profile.id);
    const stillAtDragOrigin = drag.origin.type === 'available' ? !member
      : member?.position === drag.origin.position && (drag.origin.type === 'party'
        ? member.party_id === drag.origin.partyId
        : member.is_substitute);
    if (!stillAtDragOrigin) {
      setSaveMessage('This player moved while you were dragging. Check their new position and try again.');
      return;
    }
    const source = member ? changesForSlot(member, null) : null;

    if (drop.type === 'available') {
      if (member) handleRemoveMember(member.user_id);
      return;
    }

    const target = changesForSlot({ party_id: drop.type === 'party' ? drop.partyId : null, position: drop.position }, drag.profile.id);
    if (target.expected_user_ids.includes(drag.profile.id)) return;
    if (target.expected_user_ids.length === 0) {
      if (drop.type === 'party' && !source?.party_id && activeAssignedCount >= MAX_ACTIVE_MEMBERS) return;
      if (drop.type === 'substitute' && (!source || source.party_id) && war.data.substitutes.length >= MAX_SUBSTITUTE_MEMBERS) return;
    }
    if (source && source.expected_user_ids.length !== 1) {
      setSaveMessage('This source slot has duplicate assignments. Remove the extra assignment before moving it.');
      return;
    }
    if (target.expected_user_ids.length > 1 || (!source && target.expected_user_ids.length === 1)) {
      setConfirmation({ setupId, changes: source ? [source, target] : [target] });
      return;
    }
    void saveSlots(setupId, source ? [{ ...source, next_user_id: target.expected_user_ids[0] ?? null }, target] : [target], true);
  };

  const handleCreateSetup = async () => {
    if (!canEdit) return;
    await war.createSetup(userId);
  };

  const handleExportWarSetup = () => {
    if (!war.data) return;
    const rows: Record<string, unknown>[] = [];
    for (const g of sortedGroups) {
      const offset = partyOffsetByGroupId.get(g.group.id) ?? 0;
      for (const p of g.parties) {
        const partyDisplay = p.party.party_number + offset;
        for (const m of p.members) {
          rows.push({
            Group: g.group.name,
            Party: partyDisplay,
            Position: m.position,
            Username: m.profile?.username ?? '',
            'Character Name': m.profile?.character_name ?? '',
            Class: m.profile?.character_class ?? '',
            Substitute: 'No',
          });
        }
      }
    }
    for (const s of war.data.substitutes) {
      rows.push({
        Group: 'Substitute',
        Party: '',
        Position: s.position,
        Username: s.profile?.username ?? '',
        'Character Name': s.profile?.character_name ?? '',
        Class: s.profile?.character_class ?? '',
        Substitute: 'Yes',
      });
    }
    downloadCsv(rows, `war_setup_${weekLabel.replace(/[^a-zA-Z0-9]/g, '_')}.csv`);
  };

  const handleExportPng = async () => {
    if (!warSetupRef.current) return;
    const { exportElementAsPng } = await import('../../lib/warExport');
    await exportElementAsPng(warSetupRef.current, `war_setup_${weekLabel.replace(/[^a-zA-Z0-9]/g, '_')}`);
  };

  const handleRemoveMember = (memberUserId: string) => {
    if (!canEditBoard || !war.data) return;
    const member = assignedMembers.find((row) => row.user_id === memberUserId);
    if (!member) return;
    const change = changesForSlot(member, null);
    const remaining = change.expected_user_ids.filter((id) => id !== memberUserId);
    if (remaining.length > 1) {
      setSaveMessage('This slot has several legacy assignments. Use a replacement to resolve the slot.');
      return;
    }
    void saveSlots(war.data.setup.id, [{ ...change, next_user_id: remaining[0] ?? null }]);
  };

  const handlePartySwapClick = (partyId: string) => {
    if (!canEditBoard || !war.data) return;
    if (swappingPartyId === null) {
      setSwappingPartyId(partyId);
      return;
    }
    if (swappingPartyId === partyId) {
      setSwappingPartyId(null);
      return;
    }
    const changes: WarSlotChange[] = [];
    for (let position = 1; position <= MAX_MEMBERS_PER_PARTY; position += 1) {
      const first = changesForSlot({ party_id: swappingPartyId, position }, null);
      const second = changesForSlot({ party_id: partyId, position }, null);
      if (first.expected_user_ids.length > 1 || second.expected_user_ids.length > 1) {
        setSaveMessage('Resolve the duplicate assignments before swapping these parties.');
        setSwappingPartyId(null);
        return;
      }
      changes.push({ ...first, next_user_id: second.expected_user_ids[0] ?? null });
      changes.push({ ...second, next_user_id: first.expected_user_ids[0] ?? null });
    }
    void saveSlots(war.data.setup.id, changes);
    setSwappingPartyId(null);
  };

  // ── Custom group count (min 2 groups) ──────────────────────────────
  // Next group_number = max existing + 1; name follows Group A/B/C… scheme.
  const handleAddGroup = async () => {
    if (!canEdit || !war.data || war.loading) return;
    const maxNumber = sortedGroups.reduce((max, g) => Math.max(max, g.group.group_number), 0);
    const nextNumber = maxNumber + 1;
    const letter = String.fromCharCode('A'.charCodeAt(0) + nextNumber - 1);
    await war.addGroup(war.data.setup.id, nextNumber, `Group ${letter}`);
  };

  const handleDeleteGroup = async (groupId: string, groupName: string, memberCount: number) => {
    if (!canEdit || !war.data) return;
    if (sortedGroups.length <= 2) return; // UI guard (hook has a defensive guard too)
    const suffix = memberCount > 0
      ? ` ${memberCount} assigned member${memberCount === 1 ? '' : 's'} will return to Available.`
      : ' It is empty.';
    const confirmed = window.confirm(`Delete ${groupName}?${suffix}`);
    if (!confirmed) return;
    await war.deleteGroup(groupId);
  };

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd} onDragCancel={() => setActiveDrag(null)}>
      <div className="p-3 sm:p-4 max-w-screen-2xl mx-auto">
        <WeekControls
          label={weekLabel}
          isCurrent={weekOffset === 0}
          className="mb-5"
          disabled={saving}
          onChange={(delta) => {
            setWeekOffset((week) => week + delta);
            setSaveMessage(null);
            setSwappingPartyId(null);
          }}
        />

        {war.error && (
          <div className="bg-red-900/40 border border-red-700 rounded-lg p-3 mb-4 text-red-300 text-sm flex items-center justify-between gap-3">
            <span>{war.error}</span>
            <button
              onClick={() => void war.refresh()}
              disabled={war.loading}
              className="shrink-0 rounded-md bg-red-800/70 px-3 py-1 text-white hover:bg-red-700 disabled:opacity-50"
            >
              {war.loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {legacyDraft && canEdit && (
          <div className="workspace-panel mb-4 px-4 py-3 text-sm">
            A draft from an earlier version is saved on this device. Check the latest board before re-entering any missed assignments.
          </div>
        )}

        {(saving || saveMessage) && (
          <div role="status" className="workspace-panel mb-4 px-4 py-3 text-sm">
            {saving ? 'Saving assignments…' : saveMessage}
          </div>
        )}

        {war.data?.incomplete && (
          <div className="bg-amber-900/30 border border-amber-700 rounded-lg p-3 mb-4 text-amber-300 text-sm">
            {war.data.groups.length === 0
              ? "This week's war setup exists on the server but has no groups yet. A manager needs to repair it."
              : 'Some party slots are missing on the server. A manager can open this page to repair them automatically.'}
          </div>
        )}

        {!canEdit && (
          <div className="bg-slate-900/60 border border-slate-700 rounded-lg p-3 mb-4 text-slate-300 text-sm">
            Read-only mode: You can view war setup, but only management users can edit it.
          </div>
        )}

        {!waitingForBoard && !war.error && (
        <>
        <div className="war-command-bar workspace-panel">
        <div className="war-command-stats">
          <StatCard
            label="Available"
            value={availableMembers.length}
            max={weekAttendances.filter((a) => (profileById.get(a.user_id) ?? a.profile)?.is_disabled !== true).length}
            color="emerald"
          />
          <StatCard label="Active" value={activeAssignedCount} max={MAX_ACTIVE_MEMBERS} color="indigo" />
          <StatCard
            label="Substitutes"
            value={war.data?.substitutes.length ?? 0}
            max={MAX_SUBSTITUTE_MEMBERS}
            color="amber"
          />
        </div>

        {(canEdit || war.data) && (
          <div className="war-command-actions">
            {canEdit && war.data && (
              <button type="button" onClick={handleAddGroup} disabled={saving} className="workspace-button workspace-button--primary">
                Add Group
              </button>
            )}
            <details>
              <summary className="workspace-button">Board tools</summary>
              <div className="mt-2 flex flex-wrap gap-2">
                {war.data && (
                  <>
                    <button type="button" onClick={() => void handleExportPng()} className="workspace-button">Export image</button>
                    <button type="button" onClick={handleExportWarSetup} className="workspace-button">Export CSV</button>
                  </>
                )}
                {canEdit && (
                  <>
                    <button type="button" onClick={() => setTitleManagerOpen(true)} className="workspace-button">Title Manager</button>
                    <button type="button" onClick={() => setMotwOpen(true)} className="workspace-button">Nominate Member of the Week</button>
                  </>
                )}
              </div>
            </details>
          </div>
        )}
        </div>

        {/* Class distribution — only shown when a setup exists with members assigned */}
        {classDistribution.length > 0 && (
          <ClassDistributionCard distribution={classDistribution} getClassColor={getClassColor} />
        )}
        </>
        )}

        {!war.data || waitingForBoard ? (
          war.error ? (
            <div className="text-center py-20 text-slate-400 text-sm">
              Could not load this week&apos;s war setup. Use Retry above.
            </div>
          ) : waitingForBoard ? (
            <div role="status" className="workspace-panel py-20 text-center text-sm text-slate-400">
              Loading war setup…
            </div>
          ) : (
            <div className="text-center py-20">
              <div className="text-6xl mb-4">⚔️</div>
              <h2 className="text-white text-xl font-bold mb-2">No War Setup Yet</h2>
              <p className="text-slate-400 mb-6">
                {canEdit
                  ? 'Create a war setup to start organizing parties for this week.'
                  : 'Management has not created a war setup for this week yet.'}
              </p>
              {canEdit && (
                <button
                  onClick={handleCreateSetup}
                  disabled={war.loading}
                  className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold py-3 px-8 rounded-xl transition-colors"
                >
                  {war.loading ? 'Creating…' : 'Create War Setup'}
                </button>
              )}
            </div>
          )
        ) : (
          <div className="flex flex-col xl:flex-row gap-4 items-stretch xl:items-start">
            {/* Left: Available members + Non-Select members */}
            <div className="w-full xl:w-64 xl:shrink-0 flex flex-col gap-4 xl:sticky xl:top-20">
              <AvailablePanel members={availableMembers} maybeUserIds={maybeUserIds} canEdit={canEditBoard} />
              {nonSelectProfiles.length > 0 && (
                <NonSelectPanel profiles={nonSelectProfiles} />
              )}
            </div>

            {/* Right: Groups + Substitutes */}
            <div ref={warSetupRef} className="flex-1 space-y-6 min-w-0">
              {sortedGroups.map((g) => (
                <GroupBoard
                  key={g.group.id}
                  groupData={g}
                  onRemoveMember={handleRemoveMember}
                  maybeUserIds={maybeUserIds}
                  canEdit={canEditBoard}
                  partyNumberOffset={partyOffsetByGroupId.get(g.group.id) ?? 0}
                  swappingPartyId={swappingPartyId}
                  onPartySwapClick={handlePartySwapClick}
                  onDeleteGroup={handleDeleteGroup}
                  canDeleteGroup={canEdit && sortedGroups.length > 2}
                />
              ))}

              {/* Substitutes */}
              <SubstituteBoard
                substitutes={war.data.substitutes
                  .filter((s) => !!s.profile)
                  .map((s) => ({
                    userId: s.user_id,
                    profile: s.profile as Profile,
                    position: s.position,
                  }))}
                maxSubstitutes={MAX_SUBSTITUTE_MEMBERS}
                onRemoveMember={handleRemoveMember}
                maybeUserIds={maybeUserIds}
                canEdit={canEdit}
              />
            </div>
          </div>
        )}
      </div>

      {confirmation && (
        <dialog
          ref={(dialog) => { if (dialog && !dialog.open) dialog.showModal(); }}
          onCancel={() => setConfirmation(null)}
          aria-labelledby="war-slot-confirm-title"
          className="workspace-panel workspace-dialog m-auto w-[min(calc(100%-2rem),26rem)] p-5 text-white backdrop:bg-slate-950/75"
        >
          <h2 id="war-slot-confirm-title" className="text-lg font-semibold">Replace slot assignment?</h2>
          <p className="mt-2 text-sm text-slate-400">
            Currently assigned: {confirmation.changes.at(-1)?.expected_user_ids.map((id) => {
              const profile = profileById.get(id) ?? assignedMembers.find((member) => member.user_id === id)?.profile;
              return profile?.character_name || profile?.username || 'Unknown player';
            }).join(', ')}. Replacing returns the current player to the roster.
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" className="workspace-button" onClick={() => setConfirmation(null)}>Cancel</button>
            <button type="button" className="workspace-button workspace-button--primary" onClick={() => void saveSlots(confirmation.setupId, confirmation.changes, true)}>
              Replace assignment
            </button>
          </div>
        </dialog>
      )}

      {/* Management modals */}
      {titleManagerOpen && (
        <TitleManagerModal isOpen={titleManagerOpen} onClose={() => setTitleManagerOpen(false)} />
      )}
      {motwOpen && (
        <MotWNominationModal isOpen={motwOpen} onClose={() => setMotwOpen(false)} />
      )}

      {/* Drag overlay — enhanced with scale, shadow, and smooth drop animation */}
      <DragOverlay
        dropAnimation={{
          duration: 200,
          easing: 'cubic-bezier(0.18, 0.67, 0.6, 1.22)',
          sideEffects: defaultDropAnimationSideEffects({ styles: { active: { opacity: '0.4' } } }),
        } satisfies DropAnimation}
      >
        {activeDrag ? (
          <div style={{ transform: 'scale(1.08)', filter: 'drop-shadow(0 8px 32px rgba(0,0,0,0.4))' }}>
            <MemberCard
              id={`overlay::${activeDrag.id}`}
              profile={activeDrag.profile}
              origin={activeDrag.origin}
            />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

function AvailablePanel({ members, maybeUserIds, canEdit }: { members: Profile[]; maybeUserIds: Set<string>; canEdit: boolean }) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLocaleLowerCase();
  const matches = query ? members.filter(({ username, character_name, character_class }) =>
    [username, character_name, character_class].some((value) => value?.toLocaleLowerCase().includes(query))
  ) : members;
  const { isOver, setNodeRef } = useDroppable({
    id: 'available-pool',
    data: { type: 'available' },
    disabled: !canEdit,
  });

  return (
    <div
      ref={setNodeRef}
      className={`workspace-panel flex max-h-80 w-full flex-col xl:max-h-[calc(50vh-3rem)]
        ${isOver ? 'ring-2 ring-(--workspace-accent)' : ''}`}
    >
      <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between shrink-0">
        <h3 className="workspace-section-title">Available</h3>
        <span className="bg-emerald-900/50 text-emerald-300 text-xs px-2 py-0.5 rounded-full font-medium">
          {members.length}
        </span>
      </div>
      {(members.length > 0 || query) && (
        <input
          type="search"
          aria-label="Search available players"
          placeholder="Find a player"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="workspace-field mx-3 mt-2 shrink-0"
        />
      )}

      <div className="overflow-y-auto flex-1 p-3 space-y-2">
        {matches.length === 0 ? (
          <p className="text-slate-500 text-sm text-center py-8">
            {query ? 'No matching players.' : canEdit
              ? 'Drop members here to unassign, or wait for members to submit attendance.'
              : 'No available members right now.'}
          </p>
        ) : (
          matches.map((profile) => (
            <MemberCard
              key={profile.id}
              id={`available::${profile.id}`}
              profile={profile}
              origin={{ type: 'available' }}
              isMaybe={maybeUserIds.has(profile.id)}
              disabled={!canEdit}
            />
          ))
        )}
      </div>
    </div>
  );
}

function NonSelectPanel({ profiles }: { profiles: Profile[] }) {
  return (
    <div className="w-full bg-slate-900 rounded-2xl border border-slate-700 max-h-64 xl:max-h-[calc(40vh-3rem)] flex flex-col">
      <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between shrink-0">
        <h3 className="text-slate-400 font-bold text-sm">Non-Select</h3>
        <span className="bg-slate-800 text-slate-400 text-xs px-2 py-0.5 rounded-full font-medium">
          {profiles.length}
        </span>
      </div>

      <div className="overflow-y-auto flex-1 p-3 space-y-2">
        {profiles.map((p) => (
          <div
            key={p.id}
            className="flex items-center gap-2 p-2 rounded-lg bg-slate-800/50 border border-slate-700"
          >
            {p.avatar_url ? (
              <img loading="lazy" decoding="async" src={p.avatar_url} alt={p.username ?? 'User avatar'} className="w-6 h-6 rounded-full shrink-0" />
            ) : (
              <div className="w-6 h-6 rounded-full bg-slate-700 flex items-center justify-center text-white text-xs shrink-0 font-bold">
                {(p.username ?? '?').charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="text-slate-300 text-xs font-medium truncate">
                {p.character_name ?? p.username ?? 'Unknown'}
              </p>
              {p.character_class && (
                <p className="text-slate-500 text-xs truncate">{p.character_class}</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

interface ClassDistributionCardProps {
  distribution: { cls: string; count: number }[];
  getClassColor: (cls: string | null | undefined) => string;
}

function ClassDistributionCard({ distribution, getClassColor }: ClassDistributionCardProps) {
  const total = distribution.reduce((s, d) => s + d.count, 0);
  return (
    <div className="bg-slate-900/60 rounded-xl border border-slate-700 p-4">
      <div className="flex items-center justify-between mb-3">
        <h4 className="text-white font-semibold text-sm">Class Distribution</h4>
        <span className="text-slate-400 text-xs">{total} assigned</span>
      </div>

      {/* Bar chart row */}
      <div className="flex h-3 rounded-full overflow-hidden mb-3 gap-px">
        {distribution.map(({ cls, count }) => {
          const pct = total > 0 ? (count / total) * 100 : 0;
          const color = getClassColor(cls);
          return (
            <div
              key={cls}
              title={`${cls}: ${count}`}
              style={{ width: `${pct}%`, backgroundColor: color }}
              className="transition-all"
            />
          );
        })}
      </div>

      {/* Legend */}
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {distribution.map(({ cls, count }) => {
          const color = getClassColor(cls);
          return (
            <div key={cls} className="flex items-center gap-1.5 min-w-0">
              <span
                className="inline-block w-2.5 h-2.5 rounded-sm shrink-0"
                style={{ backgroundColor: color }}
              />
              <span className="text-slate-300 text-xs truncate">{cls}</span>
              <span className="text-slate-500 text-xs font-medium">{count}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface StatCardProps {
  label: string;
  value: number;
  max: number;
  color: 'emerald' | 'indigo' | 'amber';
}

const colorMap = {
  emerald: { bg: 'bg-emerald-900/30', text: 'text-emerald-300', bar: 'bg-emerald-500' },
  indigo: { bg: 'bg-indigo-900/30', text: 'text-indigo-300', bar: 'bg-indigo-500' },
  amber: { bg: 'bg-amber-900/30', text: 'text-amber-300', bar: 'bg-amber-500' },
};

function StatCard({ label, value, max, color }: StatCardProps) {
  const c = colorMap[color];
  const pct = max > 0 ? Math.min((value / max) * 100, 100) : 0;
  return (
    <div className="war-command-stat">
      <p className="mb-1 text-xs font-medium text-slate-400">{label}</p>
      <p className={`text-xl font-bold tabular-nums sm:text-2xl ${c.text}`}>
        {value}
        <span className="text-slate-500 text-sm font-normal">/{max}</span>
      </p>
      <div className="mt-2 h-1.5 rounded-full bg-slate-700 overflow-hidden">
        <div className={`h-full rounded-full ${c.bar} transition-all`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
