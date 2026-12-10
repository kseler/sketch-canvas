import { Image as ImageIcon, Link2, LoaderCircle, Plus, Sparkles, Spline } from 'lucide-react';
import { useEffect, useState } from 'react';
import type * as Y from 'yjs';
import { useNewRoom } from '../hooks/useNewRoom';
import { useRoomTitle } from '../hooks/useRoomTitle';
import { initials } from '../lib/identity';
import type { Person } from '../lib/people';
import { renameRoom } from '../lib/roomTitle';
import type { Connection } from '../sync/room';
import { NameEditor } from './NameEditor';
import { Button } from './ui/Button';
import { Menu } from './ui/Menu';
import styles from './TopBar.module.css';

const MAX_AVATARS = 3;

export type ResultButtonState = {
  // Shown while a job runs, or once the room has a picture or a result this tab saw.
  shown: boolean;
  busy: boolean;
  // A picture or an error arrived that this tab hasn't looked at yet.
  unseen: boolean;
  onOpen: () => void;
};

type Props = {
  roomName: string;
  // Where the room's name is stored (lib/roomTitle.ts); null until the room is joined. Read here,
  // not in App, so a rename re-renders only this bar.
  roomMeta: Y.Map<unknown> | null;
  people: Person[];
  onRename: (name: string) => void;
  onGenerate: () => void;
  canGenerate: boolean;
  result: ResultButtonState;
  // The server closed the room (expired, full...): sharing it, generating, the result and the menu
  // are off; Create room is the way on (the closed-room notice offers the last picture).
  closed: boolean;
  // Not 'online': the bar says so instead of the head count, so nobody draws alone without knowing.
  connection: Connection;
};

const CONNECTION_TEXT: Record<Exclude<Connection, 'online'>, string> = {
  connecting: 'Connecting...',
  reconnecting: 'Reconnecting...',
};

// The bar across the top: the app, the room and who's in it, sharing, and Generate.
export function TopBar({ roomName, roomMeta, people, onRename, onGenerate, canGenerate, result, closed, connection }: Props) {
  const me = people.find((p) => p.isMe);
  const roomTitle = useRoomTitle(roomMeta, roomName);
  const newRoom = useNewRoom();
  const createLabel = newRoom.failed ? 'Could not create a room. Try again' : 'Create room';
  return (
    <header className={styles.bar}>
      <div className={styles.group}>
        <div className={styles.brand}>
          <span className={styles.logo} aria-hidden="true">
            <Spline size={22} />
          </span>
          <span className={`${styles.brandName} ${styles.wideOnly}`}>Sketch Canvas</span>
        </div>
        <div className={styles.divider} aria-hidden="true" />
        <div className={styles.room}>
          <span className={styles.roomName} title={`Room ${roomName}: share the link to invite people`}>
            {roomTitle}
          </span>
          <span className={styles.online}>
            <span className={styles.onlineDot} data-connection={closed ? 'online' : connection} aria-hidden="true" />
            {closed || connection === 'online' ? `${people.length} online` : null}
            {/* Only the connection text is announced (when it drops and while it is back to
                connecting), not every join or leave. */}
            <span role="status">{closed || connection === 'online' ? '' : CONNECTION_TEXT[connection]}</span>
          </span>
        </div>
        <Button onClick={newRoom.start} disabled={newRoom.starting} aria-label={createLabel} title={createLabel} className={styles.compact}>
          <Plus size={18} /> <span className={styles.wideOnly}>{newRoom.failed ? 'Try again' : 'Create room'}</span>
        </Button>
        <CopyLinkButton disabled={closed} />
      </div>

      <div className={styles.group}>
        <Avatars people={people} />
        <div className={styles.divider} aria-hidden="true" />
        {/* On phones these two move to the bottom toolbar (App passes them to Toolbar). */}
        <div className={styles.actions}>
          <GenerateActions result={result} onGenerate={onGenerate} canGenerate={canGenerate} closed={closed} />
        </div>
        <Menu label="More" disabled={closed}>
          <div className={styles.menuRow}>
            <span className={styles.menuLabel}>Your name</span>
            {me ? <NameEditor name={me.name} onRename={onRename} /> : <span className={styles.faint}>Connecting...</span>}
          </div>
          <div className={styles.menuRow}>
            <span className={styles.menuLabel}>Room name</span>
            {roomMeta ? (
              <NameEditor name={roomTitle} onRename={(name) => renameRoom(roomMeta, name)} label="Room name" />
            ) : (
              <span className={styles.faint}>Connecting...</span>
            )}
          </div>
          <div className={styles.menuRow}>
            <span className={styles.menuLabel}>Room id</span>
            <code>{roomName}</code>
          </div>
        </Menu>
      </div>
    </header>
  );
}

type CopyState = 'idle' | 'copied' | 'failed';

function CopyLinkButton({ disabled }: { disabled: boolean }) {
  const [copy, setCopy] = useState<CopyState>('idle');

  // Back to "Copy link" after a moment.
  useEffect(() => {
    if (copy === 'idle') return;
    const t = setTimeout(() => setCopy('idle'), 2000);
    return () => clearTimeout(t);
  }, [copy]);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopy('copied');
    } catch {
      setCopy('failed'); // clipboard blocked: the address bar still has the link
    }
  };

  const label = { idle: 'Copy link', copied: 'Copied!', failed: 'Copy it from the address bar' }[copy];
  return (
    <Button onClick={() => void copyLink()} disabled={disabled} aria-live="polite" aria-label={label} title={label} className={styles.compact}>
      <Link2 size={18} /> <span className={copy === 'idle' ? styles.wideOnly : undefined}>{label}</span>
    </Button>
  );
}

// A stack of avatars, overflow shown as +N. Counts people, not tabs.
function Avatars({ people }: { people: Person[] }) {
  const shown = people.slice(0, MAX_AVATARS);
  const hidden = people.length - shown.length;
  return (
    <div className={styles.avatars}>
      {shown.map((person) => {
        const title = `${person.name}${person.isMe ? ' (you)' : ''}${person.tabs > 1 ? ` · ${person.tabs} tabs` : ''}`;
        return (
          <span key={person.personId} className={styles.avatar} style={{ background: person.color }} title={title}>
            {initials(person.name)}
            {person.isMe && <span className={styles.meDot} aria-label="you" />}
          </span>
        );
      })}
      {hidden > 0 && (
        <span className={`${styles.avatar} ${styles.more}`} title={`${hidden} more`}>
          +{hidden}
        </span>
      )}
    </div>
  );
}

// Result and Generate. In the top bar on wider screens, in the bottom toolbar on phones.
export function GenerateActions({
  result,
  onGenerate,
  canGenerate,
  closed,
}: Pick<Props, 'result' | 'onGenerate' | 'canGenerate' | 'closed'>) {
  return (
    <>
      {result.shown && <ResultButton {...result} disabled={closed} />}
      <Button variant="primary" onClick={onGenerate} disabled={!canGenerate || closed} aria-label="Generate" title="Generate" className={styles.iconOnNarrow}>
        <Sparkles size={18} /> <span className={styles.label}>Generate</span>
      </Button>
    </>
  );
}

function ResultButton({ busy, unseen, onOpen, disabled }: ResultButtonState & { disabled: boolean }) {
  const label = busy ? 'Generating...' : 'Result';
  return (
    <Button
      onClick={onOpen}
      disabled={disabled}
      aria-label={unseen ? `${label} (new)` : label}
      title={label}
      className={`${styles.resultButton} ${styles.iconOnNarrow}`}
    >
      {busy ? <LoaderCircle size={18} className={styles.spin} /> : <ImageIcon size={18} />}
      <span className={styles.label}>{label}</span>
      {unseen && <span className={styles.unseen} aria-hidden="true" />}
    </Button>
  );
}
