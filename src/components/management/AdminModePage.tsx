import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { withDbTiming } from '../../lib/dbTiming';
import type { Profile } from '../../types';
import { useClassCatalog } from '../../contexts/ClassCatalogContext';
import { evictProfileFromCache, upsertProfileInCache } from '../../hooks/useAllProfiles';
import { useAccessKeys } from '../../hooks/useAccessKeys';

interface AdminModePageProps {
  userId: string;
}

type RoleOption = 'member' | 'management' | 'super_manager';
type AdminSection = 'members' | 'classes' | 'keys';
type MemberFilter = 'all' | 'active' | 'disabled' | 'management';

const ADMIN_SECTIONS: { id: AdminSection; label: string }[] = [
  { id: 'members', label: 'Members' },
  { id: 'classes', label: 'Classes' },
  { id: 'keys', label: 'Access Keys' },
];

function getRole(profile: Profile): RoleOption {
  if (profile.is_super_manager) return 'super_manager';
  if (profile.is_management) return 'management';
  return 'member';
}

function toFriendlyAdminError(message: string | undefined) {
  if (!message) return 'Admin unlock failed. Please try again.';

  if (message.includes('Admin PIN is not configured')) {
    return 'Admin PIN is not configured in Supabase yet. Run the SQL setup for admin_runtime_config first.';
  }

  if (message.includes('Could not find the function') || message.includes('verify_admin_pin')) {
    return 'Admin RPC functions are missing in Supabase. Re-run supabase/schema.sql in the SQL Editor.';
  }

  if (message.includes('Not authenticated')) {
    return 'Please sign in again before using Admin Mode.';
  }

  return message;
}

export function AdminModePage({ userId }: AdminModePageProps) {
  const { classCatalog, refreshClassCatalog } = useClassCatalog();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminError, setAdminError] = useState<string | null>(null);
  const [savingRoleId, setSavingRoleId] = useState<string | null>(null);
  const [togglingDisabledId, setTogglingDisabledId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [storedPin, setStoredPin] = useState('');
  const [newClassName, setNewClassName] = useState('');
  const [newClassColor, setNewClassColor] = useState('#64748B');
  const [classSaving, setClassSaving] = useState(false);
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [generatingKey, setGeneratingKey] = useState(false);
  const [copyMessage, setCopyMessage] = useState('');
  const [section, setSection] = useState<AdminSection>('members');
  const [keysViewed, setKeysViewed] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [memberFilter, setMemberFilter] = useState<MemberFilter>('all');
  const unlockPending = useRef(false);

  const {
    keys: accessKeys,
    loading: accessKeysLoading,
    error: accessKeysError,
    generateKey,
    deactivateKey,
    getKeyStatus,
  } = useAccessKeys(storedPin, keysViewed);

  const hasPinLength = useMemo(() => /^\d{6}$/.test(pin), [pin]);
  const visibleProfiles = useMemo(() => {
    const query = memberSearch.trim().toLocaleLowerCase();
    return profiles.filter((profile) => {
      if (memberFilter === 'active' && profile.is_disabled) return false;
      if (memberFilter === 'disabled' && !profile.is_disabled) return false;
      if (memberFilter === 'management' && !(profile.is_management || profile.is_super_manager || profile.is_admin)) return false;
      return !query || [profile.username, profile.character_name, profile.character_class]
        .some((value) => value?.toLocaleLowerCase().includes(query));
    });
  }, [profiles, memberSearch, memberFilter]);

  const loadProfiles = useCallback(async () => {
    if (!isUnlocked) return;

    setAdminLoading(true);
    setAdminError(null);

    try {
      const { data, error } = await withDbTiming('GET', 'profiles.admin', (signal) =>
        supabase.from('profiles').select('*').order('username', { ascending: true }).abortSignal(signal)
      );
      if (error) throw error;
      setProfiles((data as Profile[]) ?? []);
    } catch (error) {
      setAdminError((error as { message?: string }).message ?? 'Failed to load members');
    } finally {
      setAdminLoading(false);
    }
  }, [isUnlocked]);

  useEffect(() => {
    loadProfiles();
  }, [loadProfiles]);

  const handleUnlock = useCallback(async () => {
    if (unlockPending.current) return;
    if (!hasPinLength) {
      setPinError('PIN must be exactly 6 digits.');
      return;
    }

    unlockPending.current = true;
    setPinError(null);
    setUnlocking(true);
    let data: boolean | null = null;
    let errorMessage: string | undefined;

    try {
      const result = await withDbTiming('POST', 'verify_admin_pin', (signal) =>
        supabase.rpc('verify_admin_pin', { provided_pin: pin }).abortSignal(signal), 12_000
      );
      data = result.data as boolean | null;
      errorMessage = result.error?.message;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Admin verification failed.';
    } finally {
      unlockPending.current = false;
    }

    if (errorMessage || !data) {
      setPinError(toFriendlyAdminError(errorMessage ?? 'Incorrect admin PIN.'));
      setPin('');
      setUnlocking(false);
      return;
    }

    setStoredPin(pin);
    setIsUnlocked(true);
    setPinError(null);
    setPin('');
    setUnlocking(false);
  }, [hasPinLength, pin]);

  const handlePinChange = (value: string) => {
    const nextPin = value.replace(/\D/g, '').slice(0, 6);
    setPin(nextPin);
    if (pinError) {
      setPinError(null);
    }
  };

  const handleDeleteUser = async (targetProfile: Profile) => {
    setDeletingId(targetProfile.id);
    setAdminError(null);

    const { error } = await supabase.rpc('delete_user_with_pin', {
      target_user_id: targetProfile.id,
      provided_pin: storedPin,
    });

    if (error) {
      setAdminError(error.message);
      setDeletingId(null);
      setConfirmDeleteId(null);
      return;
    }

    evictProfileFromCache(targetProfile.id);
    setProfiles((prev) => prev.filter((p) => p.id !== targetProfile.id));
    setDeletingId(null);
    setConfirmDeleteId(null);
  };

  const handleRoleChange = async (targetProfile: Profile, nextRole: RoleOption) => {
    setSavingRoleId(targetProfile.id);
    setAdminError(null);

    const { data, error } = await supabase.rpc('set_management_level_with_pin', {
      target_user_id: targetProfile.id,
      next_role: nextRole,
      provided_pin: storedPin,
    });

    if (error) {
      setAdminError(error.message);
      setSavingRoleId(null);
      return;
    }

    setProfiles((currentProfiles) =>
      currentProfiles.map((currentProfile) =>
        currentProfile.id === targetProfile.id
          ? { ...currentProfile, ...(data as Profile) }
          : currentProfile
      )
    );
    setSavingRoleId(null);
  };

  // Disable/enable a member: they stay viewable everywhere but cannot interact
  // and are excluded from all calculations.
  const handleToggleDisabled = async (targetProfile: Profile) => {
    setTogglingDisabledId(targetProfile.id);
    setAdminError(null);

    const { data, error } = await supabase.rpc('set_member_disabled_with_pin', {
      target_user_id: targetProfile.id,
      next_disabled: !(targetProfile.is_disabled === true),
      provided_pin: storedPin,
    });

    if (error) {
      setAdminError(error.message);
      setTogglingDisabledId(null);
      return;
    }

    const updated = data as Profile | null;
    if (updated) {
      upsertProfileInCache(updated);
      setProfiles((prev) => prev.map((p) => (p.id === targetProfile.id ? { ...p, ...updated } : p)));
    }
    setTogglingDisabledId(null);
  };

  const handleAddClass = async () => {
    const className = newClassName.trim();
    const colorHex = newClassColor.trim();

    if (!className) {
      setAdminError('Class name is required.');
      return;
    }

    if (!/^#[0-9a-fA-F]{6}$/.test(colorHex)) {
      setAdminError('Color must be a valid hex code like #1E3A8A.');
      return;
    }

    setClassSaving(true);
    setAdminError(null);

    const { error } = await supabase.rpc('add_class_with_pin', {
      class_name: className,
      color_hex: colorHex,
      provided_pin: storedPin,
    });

    if (error) {
      setAdminError(error.message);
      setClassSaving(false);
      return;
    }

    setNewClassName('');
    await refreshClassCatalog();
    setClassSaving(false);
  };

  const handleLock = () => {
    setIsUnlocked(false);
    setStoredPin('');
    setPin('');
    setPinError(null);
    setConfirmDeleteId(null);
    setGeneratedKey(null);
    setCopyMessage('');
    setKeysViewed(false);
    setSection('members');
  };

  if (!isUnlocked) {
    return (
      <div className="mx-auto max-w-md p-3 pt-6 sm:p-6">
        <form
          className="workspace-panel flex flex-col gap-4 p-5 sm:p-7"
          onSubmit={(event) => { event.preventDefault(); void handleUnlock(); }}
        >
          <div>
            <h2 className="text-xl font-bold text-white">Unlock admin tools</h2>
            <p className="mt-2 text-sm text-slate-400">Enter the six-digit PIN to manage members, classes and access keys.</p>
          </div>
          <label className="flex flex-col gap-2 text-sm font-semibold text-slate-300">
            Admin PIN
            <input
              type="password"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={pin}
              onChange={(event) => handlePinChange(event.target.value)}
              maxLength={6}
              required
              disabled={unlocking}
              placeholder="Enter 6-digit PIN"
              className="workspace-field text-lg tracking-widest"
            />
          </label>
          {pinError && <p role="alert" className="text-sm text-red-300">{pinError}</p>}
          <button type="submit" disabled={!hasPinLength || unlocking} className="workspace-button workspace-button--primary">
            {unlocking ? 'Verifying PIN…' : 'Unlock Admin Mode'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-3 sm:p-6">
      <div className="admin-navigation workspace-panel flex flex-wrap items-center justify-between gap-2 p-2">
        <div role="group" aria-label="Admin section" className="flex flex-wrap gap-1">
          {ADMIN_SECTIONS.map(({ id, label }) => (
            <button key={id} type="button" onClick={() => { setSection(id); if (id === 'keys') setKeysViewed(true); }} aria-pressed={section === id}
              className={`workspace-button border-transparent ${section === id ? 'workspace-button--primary' : ''}`}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" onClick={handleLock} aria-label="Lock Admin" className="workspace-button">
          <span className="sm:hidden">Lock</span><span className="hidden sm:inline">Lock Admin</span>
        </button>
      </div>

        {adminError && (
          <div role="alert" className="bg-red-900/40 border border-red-700 rounded-lg p-3 text-red-300 text-sm">
            {adminError}
          </div>
        )}

      {section === 'members' && (
      <section className="workspace-panel p-3 sm:p-5" aria-labelledby="admin-members-heading">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h2 id="admin-members-heading" className="text-lg font-bold text-white">Members</h2>
            <span className="text-xs tabular-nums text-slate-400">{visibleProfiles.length} of {profiles.length}</span>
          </div>
          <button type="button" className="workspace-button" onClick={() => void loadProfiles()} disabled={adminLoading}>
            {adminLoading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        <div className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          <input type="search" className="workspace-field" value={memberSearch} onChange={(event) => setMemberSearch(event.target.value)}
            placeholder="Search name, character or class" aria-label="Search members" />
          <select className="workspace-field" value={memberFilter} onChange={(event) => setMemberFilter(event.target.value as MemberFilter)} aria-label="Filter members">
            <option value="all">All members</option>
            <option value="active">Active</option>
            <option value="disabled">Disabled</option>
            <option value="management">Management</option>
          </select>
        </div>
        <div className="divide-y divide-slate-700">
          {visibleProfiles.length === 0 && <p role="status" className="py-6 text-center text-sm text-slate-400">{adminLoading ? 'Loading members…' : 'No matching members.'}</p>}
          {visibleProfiles.map((listedProfile) => (
            <div
              key={listedProfile.id}
              className="flex flex-col gap-3 py-3"
            >
              <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0">
                  <p className="text-white font-medium truncate">
                    {listedProfile.username}
                    {listedProfile.id === userId && <span className="ml-2 text-xs font-normal text-slate-400">You</span>}
                    {listedProfile.is_disabled === true && (
                      <span className="ml-2 text-xs text-slate-300 bg-slate-700 border border-slate-600 rounded-full px-2 py-0.5 align-middle">
                        🚫 Disabled
                      </span>
                    )}
                  </p>
                  <p className="text-slate-400 text-sm truncate">
                    {listedProfile.character_name || 'No character name set'}
                    {listedProfile.character_class ? ` · ${listedProfile.character_class}` : ''}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => handleToggleDisabled(listedProfile)}
                    disabled={togglingDisabledId === listedProfile.id}
                    className={`min-h-11 text-xs px-3 py-2 rounded-lg border transition-colors disabled:opacity-50 ${
                      listedProfile.is_disabled === true
                        ? 'bg-emerald-900/40 border-emerald-800 text-emerald-300 hover:bg-emerald-800/60'
                        : 'bg-amber-900/40 border-amber-800 text-amber-300 hover:bg-amber-800/60'
                    }`}
                    title={
                      listedProfile.is_disabled === true
                        ? 'Re-enable this member'
                        : 'Disable this member: view-only, excluded from all calculations'
                    }
                  >
                    {togglingDisabledId === listedProfile.id
                      ? 'Saving…'
                      : listedProfile.is_disabled === true
                        ? 'Enable'
                        : 'Disable'}
                  </button>
                  <select
                    aria-label={`Role for ${listedProfile.username}`}
                    value={getRole(listedProfile)}
                    onChange={(event) => handleRoleChange(listedProfile, event.target.value as RoleOption)}
                    disabled={savingRoleId === listedProfile.id}
                    className="workspace-field"
                  >
                    <option value="member">Member</option>
                    <option value="management">Management</option>
                    <option value="super_manager">Super Manager</option>
                  </select>
                  {listedProfile.id !== userId && (
                    <button
                      onClick={() => setConfirmDeleteId(listedProfile.id)}
                      disabled={deletingId === listedProfile.id}
                      className="workspace-button workspace-button--danger"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>

              {/* Inline delete confirmation */}
              {confirmDeleteId === listedProfile.id && (
                <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 p-3 rounded-lg bg-red-950/60 border border-red-800">
                  <p className="text-red-300 text-sm flex-1">
                    Permanently delete <strong>{listedProfile.username}</strong>? This removes their account and all data.
                  </p>
                  <div className="flex gap-2 shrink-0">
                    <button
                      onClick={() => handleDeleteUser(listedProfile)}
                      disabled={deletingId === listedProfile.id}
                      className="text-xs px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-600 text-white font-semibold transition-colors disabled:opacity-50"
                    >
                      {deletingId === listedProfile.id ? 'Deleting…' : 'Confirm Delete'}
                    </button>
                    <button
                      onClick={() => setConfirmDeleteId(null)}
                      className="text-xs px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-300 transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
      )}

      {section === 'classes' && (
      <section className="workspace-panel p-3 sm:p-5">
        <h3 className="text-white font-bold text-base mb-2">Class Catalog</h3>
        <p className="text-slate-400 text-sm mb-4">
          Add new classes for future updates and assign their color badges.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_auto] gap-2 mb-4">
          <input
            type="text"
            value={newClassName}
            onChange={(event) => setNewClassName(event.target.value)}
            placeholder="Class name (e.g. Shadowcaster)"
            className="workspace-field"
          />
          <input
            type="color"
            value={newClassColor}
            onChange={(event) => setNewClassColor(event.target.value.toUpperCase())}
            className="h-11 w-full md:w-14 rounded-lg border border-slate-600 bg-slate-800 p-1"
            title="Class color"
          />
          <button
            onClick={handleAddClass}
            disabled={classSaving}
            className="workspace-button workspace-button--primary"
          >
            {classSaving ? 'Adding…' : 'Add class'}
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {classCatalog.map((item) => (
            <span
              key={item.name}
              className="text-xs font-medium text-white px-2 py-1 rounded-full"
              style={{ backgroundColor: item.color_hex }}
            >
              {item.name}
            </span>
          ))}
        </div>
      </section>
      )}

      {section === 'keys' && (
      <section className="workspace-panel p-3 sm:p-5">
        <h3 className="text-white font-bold text-base mb-2">Access Keys</h3>
        <p className="text-slate-400 text-sm mb-4">
          Generate 6-digit keys for new members. Each key expires 14 days after creation. You can deactivate keys anytime.
        </p>

        {accessKeysError && (
          <div className="bg-red-900/40 border border-red-700 rounded-lg p-3 mb-4 text-red-300 text-sm">
            {accessKeysError}
          </div>
        )}

        {/* Generate Key */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 mb-6">
          <button
            onClick={async () => {
              setGeneratingKey(true);
              setGeneratedKey(null);
              setCopyMessage('');
              const code = await generateKey();
              if (code) setGeneratedKey(code);
              setGeneratingKey(false);
            }}
            disabled={generatingKey}
            className="workspace-button workspace-button--primary"
          >
            {generatingKey ? 'Generating…' : 'Generate Key'}
          </button>

          {generatedKey && (
            <div className="flex items-center gap-2 bg-slate-800 border border-emerald-700 rounded-lg px-4 py-2">
              <span className="text-emerald-400 text-sm font-medium">New key:</span>
              <span className="text-white text-lg font-mono font-bold tracking-widest">{generatedKey}</span>
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(generatedKey);
                    setCopyMessage('Copied');
                  } catch {
                    setCopyMessage('Select the code to copy it manually.');
                  }
                }}
                className="text-xs text-indigo-400 hover:text-indigo-300 ml-2"
              >
                Copy key
              </button>
            </div>
          )}
        </div>
        {copyMessage && <p role="status" className="mb-3 text-sm text-slate-300">{copyMessage}</p>}

        {accessKeysLoading ? (
          <p role="status" className="py-4 text-sm text-slate-400">Loading keys…</p>
        ) : accessKeys.length === 0 ? (
          <p className="py-4 text-sm text-slate-400">No keys generated yet.</p>
        ) : (
          <ul className="divide-y divide-slate-700">
            {accessKeys.map((key) => {
              const status = getKeyStatus(key);
              return (
                <li key={key.id} className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 py-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-semibold tracking-wider text-white">{key.key_code}</span>
                      <span className={`text-xs font-medium ${status.color}`}>{status.label}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Created {new Date(key.created_at).toLocaleDateString()} · Expires {new Date(key.expires_at).toLocaleDateString()}
                    </p>
                  </div>
                  {status.label === 'Active' && (
                    <button type="button" className="workspace-button workspace-button--danger" onClick={() => void deactivateKey(key.id)}>
                      Deactivate
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      )}
    </div>
  );
}
