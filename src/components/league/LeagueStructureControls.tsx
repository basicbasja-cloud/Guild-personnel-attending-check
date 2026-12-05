import { useEffect, useId, useRef, useState } from 'react';
import type { LeaguePlan, LeagueSeason, UseLeagueBoardReturn } from '../../hooks/useLeagueBoard';

type Action =
  | { type: 'add-season' }
  | { type: 'add-plan'; season: LeagueSeason }
  | { type: 'delete'; kind: 'season' | 'plan'; id: string; name: string };

interface Props {
  board: UseLeagueBoardReturn;
  season: LeagueSeason | null;
  plans: LeaguePlan[];
  activePlan: LeaguePlan | null;
  canEdit: boolean;
  onSeasonChange: (seasonId: string) => void;
  onSeasonCreated: (seasonId: string) => void;
}

function StructureDialog({ action, board, onClose, onSeasonCreated }: Pick<Props, 'board' | 'onSeasonCreated'> & {
  action: Action;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const removing = action.type === 'delete';
  const title = removing ? `Delete ${action.kind}` : action.type === 'add-season' ? 'Add season' : 'Add plan';

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  function close() {
    dialog.current?.close();
    onClose();
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (!removing && !name.trim())) return;
    setBusy(true);
    setError('');
    try {
      if (action.type === 'add-season') {
        const season = await board.createSeason(name.trim());
        onSeasonCreated(season.id);
      } else if (action.type === 'add-plan') {
        await board.createPlan(action.season.id, name.trim());
      } else {
        await board.deleteItem(action.kind, action.id);
      }
      close();
    } catch (reason) {
      const failure = reason as { message?: string; code?: string };
      setError(failure.code === 'PGRST202'
        ? 'The League Board database update is required for this action.'
        : failure.message ?? 'Could not save. Try again.');
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="workspace-dialog workspace-panel"
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <h2 id={titleId} className="text-xl font-bold text-white">{title}</h2>
        {removing ? (
          <p className="text-sm text-slate-300 break-words">
            Delete <strong>{action.name}</strong>? {action.kind === 'season'
              ? 'This removes its plans and their map contents.'
              : 'This removes its map markers and drawings.'}
          </p>
        ) : (
          <label className="flex flex-col gap-2 text-sm font-semibold">
            {action.type === 'add-season' ? 'Season name' : 'Plan name'}
            <input autoFocus required disabled={busy} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} className="workspace-field" />
          </label>
        )}
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" autoFocus={removing} onClick={close} disabled={busy} className="workspace-button">Cancel</button>
          <button
            type="submit"
            disabled={busy || (!removing && !name.trim())}
            className={`workspace-button ${removing ? 'workspace-button--danger' : 'workspace-button--primary'}`}
          >
            {busy ? 'Saving…' : removing ? title : 'Create'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function LeagueStructureControls({ board, season, plans, activePlan, canEdit, onSeasonChange, onSeasonCreated }: Props) {
  const [action, setAction] = useState<Action | null>(null);
  const canDeleteSeason = board.seasons.length > 1
    && (plans.length === 0 || board.plans.some((plan) => plan.season_id !== season?.id));
  return (
    <section aria-label="Board selection" className="workspace-panel grid gap-4 p-3 sm:grid-cols-2 sm:p-4">
      <div className="min-w-0">
        <label htmlFor="league-season" className="mb-2 block text-xs font-semibold text-slate-400">Season</label>
        <div className="flex flex-wrap items-center gap-2">
          <select id="league-season" className="workspace-field min-w-28 flex-1" value={season?.id ?? ''} disabled={!board.seasons.length}
            onChange={(event) => onSeasonChange(event.target.value)}>
            {!board.seasons.length && <option value="">No seasons</option>}
            {board.seasons.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          {canEdit && <button type="button" className="workspace-button workspace-button--primary" onClick={() => setAction({ type: 'add-season' })}>Add season</button>}
          {canEdit && season && canDeleteSeason && (
            <button type="button" className="workspace-button workspace-button--danger" onClick={() => setAction({ type: 'delete', kind: 'season', id: season.id, name: season.name })}>Delete season</button>
          )}
        </div>
        {canEdit && season && !canDeleteSeason && (
          <p className="mt-1.5 text-xs text-slate-400">{board.seasons.length === 1 ? 'Keep at least one season.' : 'Add a plan to another season before deleting this season.'}</p>
        )}
      </div>
      <div className="min-w-0">
        <label htmlFor="league-plan" className="mb-2 block text-xs font-semibold text-slate-400">Plan</label>
        <div className="flex flex-wrap items-center gap-2">
          <select id="league-plan" className="workspace-field min-w-28 flex-1" value={activePlan?.id ?? ''} disabled={!plans.length}
            onChange={(event) => board.setActivePlanId(event.target.value)}>
            {!activePlan && <option value="">{plans.length ? 'Select a plan' : 'No plans'}</option>}
            {plans.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
          </select>
          {canEdit && season && <button type="button" className="workspace-button workspace-button--primary" onClick={() => setAction({ type: 'add-plan', season })}>Add plan</button>}
          {canEdit && activePlan && plans.length > 1 && (
            <button type="button" className="workspace-button workspace-button--danger" onClick={() => setAction({ type: 'delete', kind: 'plan', id: activePlan.id, name: activePlan.name })}>Delete plan</button>
          )}
        </div>
        {canEdit && plans.length === 1 && <p className="mt-1.5 text-xs text-slate-400">Keep at least one plan per season.</p>}
      </div>
      {canEdit && action && <StructureDialog action={action} board={board} onClose={() => setAction(null)} onSeasonCreated={onSeasonCreated} />}
    </section>
  );
}
