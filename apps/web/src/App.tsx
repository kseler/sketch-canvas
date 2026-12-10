import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import styles from './App.module.css';
import { Canvas } from './components/Canvas';
import { Landing } from './components/Landing';
import { ResultPanel } from './components/ResultPanel';
import { RoomClosedNotice } from './components/RoomClosedNotice';
import { Toolbar } from './components/Toolbar';
import { GenerateActions, TopBar } from './components/TopBar';
import { useHasPicture } from './hooks/useHasPicture';
import { useIdentity } from './hooks/useIdentity';
import { useJob } from './hooks/useJob';
import { useNote } from './hooks/useNote';
import { usePeople } from './hooks/usePeople';
import { useRoomName } from './hooks/useRoomName';
import { useUndo } from './hooks/useUndo';
import { getBotToken } from './lib/botCheck';
import { exportSketch } from './lib/exportSketch';
import { requestGenerate, requestStop } from './lib/generateClient';
import { budgetUsedPercent, isActive, jobMeter, jobText } from './lib/jobs';
import { resultButton, viewedAfterLooking } from './lib/resultButton';
import { readStrokes } from './lib/strokes';
import { canUndoClear } from './lib/undo';
import { COLORS, ERASER_SCALE, type Size } from './lib/tools';
import { joinRoom, type Connection, type Room } from './sync/room';
import type { Tool } from './types';

// Before a room is joined: never closed.
const noSubscription = () => () => {};
const notClosed = () => null;
const notJoined = (): Connection => 'connecting';

// No room in the URL: the landing page, whose button makes one. Otherwise the room.
export function App() {
  const roomName = useRoomName();
  return roomName === null ? <Landing /> : <RoomView roomName={roomName} />;
}

function RoomView({ roomName }: { roomName: string }) {
  const [joined, setJoined] = useState<Room | null>(null);
  // Right after a room switch, `joined` still holds the old room for one render; ignore it.
  const room = joined?.name === roomName ? joined : null;
  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState(COLORS[0]!);
  const [size, setSize] = useState<Size>(4);
  const [identity, rename] = useIdentity();
  const people = usePeople(room?.awareness ?? null);
  const width = tool === 'eraser' ? size * ERASER_SCALE : size;

  // Join the room in the URL. When it changes, the cleanup leaves the old room first
  // (disconnects and removes us from its awareness), then the new one is joined.
  useEffect(() => {
    const r = joinRoom(roomName);
    // The room is a connection this effect opens and closes; the state only hands it to render.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- an external resource made here
    setJoined(r);
    return () => r.destroy();
  }, [roomName]);

  // Announce who we are to everyone in the room (awareness), and again after a rename here or in
  // another of your tabs.
  useEffect(() => {
    room?.awareness.setLocalStateField('user', identity);
  }, [room, identity]);

  // Clear wipes the drawing for everyone in the room, so ask first. Whoever cleared can undo it,
  // unless the drawing is too big to send back (lib/undo.ts).
  const clearCanvas = () => {
    if (!room || room.strokes.length === 0) return;
    const undoable = canUndoClear(room.strokes);
    const question = `Clear the canvas for everyone in this room? ${undoable ? 'You can undo it.' : 'This drawing is too big to undo.'}`;
    if (window.confirm(question)) {
      room.strokes.delete(0, room.strokes.length);
      if (!undoable) room.undo.clear();
    }
  };

  // One request at a time, so a double click can't send (and later pay for) a sketch twice. The ref
  // blocks a second click at once; the state only greys out the button on the next render.
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);

  // The room's generation, shared by everyone in the room: while it runs, Generate is off for all
  // of them (the server's room lock is the real gate; this just says so before anyone clicks).
  // `seen`: jobs this tab saw running (capped at SEEN_JOBS_MAX).
  const jobView = useJob(room?.job);
  const { job, seen } = jobView;
  const generating = isActive(job);
  // The job this tab started itself, kept apart from `seen` so a peer flashing fake job ids can't
  // push it out. Tied to this join of the room (the room object), like `seen`. `stopCode` is what
  // lets this tab stop it.
  const [mine, setMine] = useState<{ room: Room; id: string; stopCode: string } | null>(null);
  const seenOrMine = { has: (id: string) => (mine?.room === room && mine.id === id) || seen.has(id) };

  // This tab's own message; it steps aside once the room or the job changes (hooks/useNote.ts).
  const { note, writeNote } = useNote(room, jobView);

  // The result panel. Open for one room at a time (switching rooms closes it), and the last ended
  // job seen in it, for the Result button's dot.
  const [panelFor, setPanelFor] = useState<Room | null>(null);
  const [viewed, setViewed] = useState<{ room: Room; job: string | null } | null>(null);
  // The server closed this room for good (sync/closeReason.ts): RoomClosedNotice covers the stage,
  // everything under it goes inert (the panel closes), and the top bar's room actions go off.
  const closed = useSyncExternalStore(room?.subscribeClosed ?? noSubscription, room?.closed ?? notClosed) !== null;
  // Generate waits until the room is connected and synced: before the first sync this tab doesn't
  // have the drawing yet ("Draw something first" would be wrong), and offline the job's result
  // couldn't reach it.
  const connection = useSyncExternalStore(room?.subscribeClosed ?? noSubscription, room?.connection ?? notJoined);
  const panelOpen = room !== null && panelFor === room && !closed;
  const hasPicture = useHasPicture(room?.images);
  const viewedJob = viewed?.room === room ? viewed.job : null;
  const result = resultButton({
    job,
    seen: seenOrMine,
    hasPicture,
    panelOpen,
    viewedJob,
  });
  const lookedAt = viewedAfterLooking(job, viewedJob);
  // Undo and redo of this tab's own drawing; the keys are off while the panel or the closed-room
  // notice covers the canvas.
  const undo = useUndo(room?.undo ?? null, !panelOpen && !closed);
  const openPanel = () => {
    if (!room) return;
    setPanelFor(room);
    setViewed({ room, job: lookedAt });
  };
  const closePanel = useCallback(() => {
    setPanelFor(null);
    if (room) setViewed({ room, job: lookedAt });
  }, [room, lookedAt]);

  // Export the room's sketch and send it to the server. A canvas with no ink (empty, or only eraser
  // strokes on blank paper) is not sent: once the pipeline is built, every request costs money.
  // fresh: Regenerate, which asks for a new picture instead of the cached one.
  const generate = async ({ fresh = false }: { fresh?: boolean } = {}) => {
    if (!room || sendingRef.current || generating) return;
    const forRoom = room;
    const show = (text: string) => writeNote(forRoom, text);
    const strokes = readStrokes(room.strokes);
    if (!strokes.some((s) => s.tool !== 'eraser')) {
      show('Draw something first.');
      return;
    }
    sendingRef.current = true;
    setSending(true);
    show('Sending the sketch...');
    try {
      // Null when everything drawn was erased again: nothing to send, and nothing to pay for.
      const sketch = await exportSketch(strokes);
      if (!sketch) {
        show('Draw something first.');
        return;
      }
      // The bot check (lib/botCheck.ts): null when it is off on the server.
      let turnstile: string | null;
      try {
        turnstile = await getBotToken('generate');
      } catch {
        show('Could not confirm you are human. Try again.');
        return;
      }
      const reply = await requestGenerate(forRoom.name, sketch, { fresh, ...(turnstile ? { turnstile } : {}) });
      if (reply.ok) {
        setMine({ room: forRoom, id: reply.jobId, stopCode: reply.stopCode });
        // Whoever clicked Generate watches it happen; everyone else gets the Result button's dot.
        setPanelFor(forRoom);
      }
      // Once the job has started, the shared job status takes over.
      show(reply.ok ? '' : reply.error);
    } catch (err) {
      console.error('Exporting the sketch failed:', err);
      show('Could not export the sketch.');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const canGenerate = room !== null && connection === 'online' && !sending && !generating;
  // Only whoever started the running job can stop it. The shared status then says "Stopped."
  const stopCode = generating && room && mine?.room === room && mine.id === job?.id ? mine.stopCode : '';
  const stop = async () => {
    if (!room || !stopCode) return;
    const forRoom = room;
    const error = await requestStop(stopCode);
    if (error) writeNote(forRoom, error);
  };
  const shownJob = job && seenOrMine.has(job.id) ? job : null;
  // The cost meter: the last ended job's, shown to everyone in the room.
  const meter = jobMeter(job);

  return (
    <div className={styles.app}>
      <TopBar
        roomName={roomName}
        roomMeta={room?.meta ?? null}
        people={people}
        onRename={rename}
        onGenerate={() => void generate()}
        canGenerate={canGenerate}
        result={{ ...result, onOpen: openPanel }}
        closed={closed}
        connection={connection}
      />
      <main className={styles.stage}>
        {room ? (
          <>
            {/* Slides aside when the result panel opens (moved, not resized, so the drawing keeps
                its scale) and sits under an overlay that blocks drawing until the panel closes. */}
            <div className={styles.workspace} data-shifted={panelOpen} inert={panelOpen || closed}>
              {/* key: a fresh canvas per room, so nothing half-drawn carries over. */}
              <Canvas key={room.name} strokes={room.strokes} awareness={room.awareness} tool={tool} color={color} width={width} />
              <div className={styles.dock}>
                {/* Always there, so screen readers announce the text when it appears; hidden when empty. */}
                <p className={styles.toast} role="status">
                  {panelOpen ? '' : note}
                </p>
                <Toolbar
                  tool={tool}
                  color={color}
                  size={size}
                  onTool={setTool}
                  onColor={setColor}
                  onSize={setSize}
                  onClear={clearCanvas}
                  undo={undo}
                  actions={<GenerateActions result={{ ...result, onOpen: openPanel }} onGenerate={() => void generate()} canGenerate={canGenerate} closed={closed} />}
                />
              </div>
            </div>
            {panelOpen && <div className={styles.overlay} onClick={closePanel} aria-hidden="true" />}
            <RoomClosedNotice room={room} />
            <ResultPanel
              key={`${room.name}-result`}
              open={panelOpen}
              images={room.images}
              busy={generating}
              status={note || jobText(job, seenOrMine)}
              failed={!note && shownJob?.status === 'failed'}
              canRegenerate={canGenerate}
              onRegenerate={() => void generate({ fresh: true })}
              onStop={stopCode ? () => void stop() : undefined}
              budgetUsed={meter ? budgetUsedPercent(meter) : undefined}
              onClose={closePanel}
            />
          </>
        ) : (
          <p className={styles.connecting}>Connecting...</p>
        )}
      </main>
    </div>
  );
}
