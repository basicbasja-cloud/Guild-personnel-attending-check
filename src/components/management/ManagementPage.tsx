import { useState, useCallback, useMemo, useRef } from 'react';
import { format, addWeeks } from 'date-fns';
import {
  DndContext,
  DragOverlay,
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
import { useWarSetup } from '../../hooks/useWarSetup';
import { useAllProfiles } from '../../hooks/useAllProfiles';
import { MemberCard } from './MemberCard';
import { GroupBoard, SubstituteBoard } from './GroupBoard';
import type { Profile, WarPartyMember } from '../../types';
import { MAX_ACTIVE_MEMBERS, MAX_SUBSTITUTE_MEMBERS, MAX_PARTIES_PER_GROUP } from '../../types';
import { useClassCatalog } from '../../contexts/ClassCatalogContext';
import { downloadCsv } from '../../lib/exportCsv';
import { TitleManagerModal } from '../titles/TitleManagerModal';
import { MotWNominationModal } from '../motw/MotWNominationModal';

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

  const { weekAttendances, currentWeekStart } = useAttendance(userId, targetWeek);
  const war = useWarSetup(targetWeek);
  const { profiles: allProfiles } = useAllProfiles();
  const { getClassColor } = useClassCatalog();

  const [activeDrag, setActiveDrag] = useState<ActiveDragData | null>(null);
  const [swappingPartyId, setSwappingPartyId] = useState<string | null>(null);
  const warSetupRef = useRef<HTMLDivElement>(null);
  const [titleManagerOpen, setTitleManagerOpen] = useState(false);
  const [motwOpen, setMotwOpen] = useState(false);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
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
    .map((a) => a.profile ?? profileById.get(a.user_id))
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
        const p = a.profile ?? profileById.get(a.user_id);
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

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!canEdit) return;
      setActiveDrag(null);
      const { active, over } = event;
      if (!over || !war.data) return;

      const dragData = active.data.current as {
        profile: Profile;
        origin: ActiveDragData['origin'];
      };
      const dropData = over.data.current as
        | { type: 'party'; partyId: string; groupId: string; position: number }
        | { type: 'substitute'; position: number }
        | { type: 'available' }
        | undefined;

      if (!dropData) return;

      const setupId = war.data.setup.id;
      const dragUserId = dragData.profile.id;

      if (dropData.type === 'available') {
        // Drop back to available → remove from setup
        war.removeMember(setupId, dragUserId);
        return;
      }

      if (dropData.type === 'party') {
        const { partyId, position } = dropData;
        // Check capacity
        const groupData = war.data.groups.find((g) =>
          g.parties.some((p) => p.party.id === partyId)
        );
        const partyData = groupData?.parties.find((p) => p.party.id === partyId);
        const existingInSlot = partyData?.members.find((m) => m.position === position);

        if (existingInSlot && existingInSlot.user_id !== dragUserId) {
          // Swap
          const dragOrigin = dragData.origin;
          if (dragOrigin.type === 'party') {
            war.swapMembers(
              setupId,
              dragUserId,
              existingInSlot.user_id,
              dragOrigin.partyId,
              dragOrigin.position,
              false,
              partyId,
              position,
              false,
              dragData.profile,
              existingInSlot.profile
            );
          } else if (dragOrigin.type === 'substitute') {
            war.swapMembers(
              setupId,
              dragUserId,
              existingInSlot.user_id,
              null,
              dragOrigin.position,
              true,
              partyId,
              position,
              false,
              dragData.profile,
              existingInSlot.profile
            );
          } else {
            // From available → displace existing member back to available
            war.removeMember(setupId, existingInSlot.user_id);
            war.assignMember(setupId, dragUserId, partyId, position, false, dragData.profile);
          }
        } else if (!existingInSlot) {
          if (activeAssignedCount >= MAX_ACTIVE_MEMBERS && dragData.origin.type === 'available') {
            return; // Capacity reached
          }
          war.assignMember(setupId, dragUserId, partyId, position, false, dragData.profile);
        }
        return;
      }

      if (dropData.type === 'substitute') {
        const { position } = dropData;
        const existingSub = war.data.substitutes.find((s) => s.position === position);

        if (existingSub && existingSub.user_id !== dragUserId) {
          // Swap substitute slots
          const dragOrigin = dragData.origin;
          if (dragOrigin.type === 'substitute') {
            war.swapMembers(
              setupId,
              dragUserId,
              existingSub.user_id,
              null,
              dragOrigin.position,
              true,
              null,
              position,
              true,
              dragData.profile,
              existingSub.profile
            );
          } else if (dragOrigin.type === 'party') {
            war.swapMembers(
              setupId,
              dragUserId,
              existingSub.user_id,
              dragOrigin.partyId,
              dragOrigin.position,
              false,
              null,
              position,
              true,
              dragData.profile,
              existingSub.profile
            );
          } else {
            war.removeMember(setupId, existingSub.user_id);
            war.assignMember(setupId, dragUserId, null, position, true, dragData.profile);
          }
        } else if (!existingSub) {
          if (
            war.data.substitutes.length >= MAX_SUBSTITUTE_MEMBERS &&
            dragData.origin.type === 'available'
          ) {
            return;
          }
          war.assignMember(setupId, dragUserId, null, position, true, dragData.profile);
        }
      }
    },
    [war, activeAssignedCount, canEdit]
  );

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
    if (!canEdit) return;
    if (!war.data) return;
    war.removeMember(war.data.setup.id, memberUserId);
  };

  const handlePartySwapClick = (partyId: string) => {
    if (!canEdit || !war.data) return;
    if (swappingPartyId === null) {
      setSwappingPartyId(partyId);
      return;
    }
    if (swappingPartyId === partyId) {
      setSwappingPartyId(null);
      return;
    }
    war.swapEntireParty(war.data.setup.id, swappingPartyId, partyId);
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
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <div className="p-3 sm:p-4 max-w-screen-2xl mx-auto">
        {/* Week selector */}
        <div className="flex items-center justify-between mb-6">
          <button
            onClick={() => setWeekOffset((w) => w - 1)}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
          >
            ◀
          </button>
          <div className="text-center">
            <p className="text-white font-semibold">{weekLabel}</p>
            {weekOffset === 0 && (
              <span className="text-xs text-indigo-400 font-medium">Current Week</span>
            )}
          </div>
          <button
            onClick={() => setWeekOffset((w) => w + 1)}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
          >
            ▶
          </button>
        </div>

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

        {/* Stats bar */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
          <StatCard
            label="Available"
            value={weekAttendances.filter((a) => a.status === 'join' || a.status === 'maybe').length}
            max={weekAttendances.length}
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

        {/* Class distribution — only shown when a setup exists with members assigned */}
        {classDistribution.length > 0 && (
          <ClassDistributionCard distribution={classDistribution} getClassColor={getClassColor} />
        )}

        {/* Management actions */}
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <button
              onClick={() => setTitleManagerOpen(true)}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-600 text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
            >
              👑 Title Manager
            </button>
            <button
              onClick={() => setMotwOpen(true)}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-600 text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
            >
              🌟 Nominate MotW
            </button>
            {war.data && (
              <button
                onClick={handleAddGroup}
                disabled={war.loading}
                className="text-xs px-3 py-1.5 rounded-lg bg-indigo-700 border border-indigo-600 text-white hover:bg-indigo-600 disabled:opacity-50 transition-colors"
                title="Add a new group (Group C, D, …) with 5 empty parties"
              >
                ➕ Add Group
              </button>
            )}
          </div>
        )}

        {war.data && (
          <div className="flex justify-end gap-2 mt-2 mb-4">
            <button
              onClick={() => void handleExportPng()}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-600 text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
              title="Export war setup as PNG image"
            >
              🖼️ Export as Image
            </button>
            <button
              onClick={handleExportWarSetup}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-600 text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
              title="Export war setup to CSV (opens in Excel)"
            >
              ⬇ Export CSV
            </button>
          </div>
        )}

        {!war.data ? (
          war.error ? (
            <div className="text-center py-20 text-slate-400 text-sm">
              Could not load this week&apos;s war setup. Use Retry above.
            </div>
          ) : war.loading ? (
            <div role="status" className="py-20 text-center text-sm text-slate-400">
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
              <AvailablePanel members={availableMembers} maybeUserIds={maybeUserIds} canEdit={canEdit} />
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
                  canEdit={canEdit}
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
  const { isOver, setNodeRef } = useDroppable({
    id: 'available-pool',
    data: { type: 'available' },
    disabled: !canEdit,
  });

  return (
    <div
      ref={setNodeRef}
      className={`w-full bg-slate-900 rounded-2xl border transition-colors max-h-80 xl:max-h-[calc(50vh-3rem)] flex flex-col
        ${isOver ? 'border-indigo-500' : 'border-slate-700'}`}
    >
      <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between shrink-0">
        <h3 className="text-white font-bold">Available</h3>
        <span className="bg-emerald-900/50 text-emerald-300 text-xs px-2 py-0.5 rounded-full font-medium">
          {members.length}
        </span>
      </div>

      <div className="overflow-y-auto flex-1 p-3 space-y-2">
        {members.length === 0 ? (
          <p className="text-slate-500 text-sm text-center py-8">
            {canEdit
              ? 'Drop members here to unassign, or wait for members to submit attendance.'
              : 'No available members right now.'}
          </p>
        ) : (
          members.map((profile) => (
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
    <div className={`${c.bg} rounded-xl border border-slate-700 p-4`}>
      <p className="text-slate-400 text-xs font-medium mb-1">{label}</p>
      <p className={`text-2xl font-bold ${c.text}`}>
        {value}
        <span className="text-slate-500 text-sm font-normal">/{max}</span>
      </p>
      <div className="mt-2 h-1.5 rounded-full bg-slate-700 overflow-hidden">
        <div className={`h-full rounded-full ${c.bar} transition-all`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
