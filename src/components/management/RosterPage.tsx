import { lazy, Suspense, useState } from 'react';
import { format, addWeeks } from 'date-fns';
import { useAttendance } from '../../hooks/useAttendance';
import { useAllProfiles } from '../../hooks/useAllProfiles';
import { preloadProfilePage } from '../../hooks/useProfilePage';
import { AttendanceList } from './AttendanceList';

const ProfilePage = lazy(() =>
  import('../profile/ProfilePage').then((module) => ({ default: module.ProfilePage }))
);

interface RosterPageProps {
  userId: string;
  isManagement: boolean;
}

export function RosterPage({ userId, isManagement }: RosterPageProps) {
  const [weekOffset, setWeekOffset] = useState(0);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const targetWeek = weekOffset === 0 ? undefined : addWeeks(new Date(), weekOffset);

  const { weekAttendances, weekStartStr, currentWeekStart } = useAttendance(null, targetWeek, true);
  const { profiles: allProfiles, loading: profilesLoading } = useAllProfiles(true);

  const weekLabel = format(currentWeekStart, "EEEE MMM dd, yyyy");

  return (
    <div className="max-w-2xl mx-auto p-4 pt-6">
      {/* Week selector */}
      <div className="flex items-center justify-between mb-6 gap-2">
        <button
          onClick={() => setWeekOffset((w) => w - 1)}
          className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors touch-manipulation"
        >
          ◀
        </button>
        <div className="text-center min-w-0 flex-1">
          <p className="text-white font-semibold text-sm sm:text-base">{weekLabel}</p>
          {weekOffset === 0 && (
            <span className="text-xs text-indigo-400 font-medium">Current Week</span>
          )}
        </div>
        <button
          onClick={() => setWeekOffset((w) => w + 1)}
          className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors touch-manipulation"
        >
          ▶
        </button>
      </div>

      <AttendanceList
        attendances={weekAttendances}
        weekStartStr={weekStartStr}
        allProfiles={allProfiles}
        profilesLoading={profilesLoading}
        onMemberClick={(id) => {
          void preloadProfilePage(id);
          setSelectedProfileId(id);
        }}
      />

      {selectedProfileId && (
        <Suspense fallback={
          <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-slate-950/70 text-sm text-slate-200">
            Loading profile…
          </div>
        }>
          <ProfilePage
            userId={selectedProfileId}
            currentUserId={userId}
            isManagement={isManagement}
            readOnly={true}
            onClose={() => setSelectedProfileId(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

