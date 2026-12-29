import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const html = readFileSync('scripts/motion-preview.html', 'utf8');
const script = html.split('<script>')[1]!.split('</script>')[0]!;

// Exercise the offline page's controls without a decoder, browser or network.
function page() {
  class Element {
    children: Element[] = [];
    disabled = false;
    hidden = false;
    value = '';
    currentTime = 0;
    duration = 10;
    videoWidth = 640;
    playbackRate = 1;
    playing = false;
    seeking = false;
    onseeked!: () => void;
    textContent = '';
    src = '';
    onclick!: () => void;
    onchange!: (e: {target: unknown}) => void;
    onloadeddata!: () => void;
    onload!: () => void;
    onerror!: () => void;
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    querySelector() { return this; }
    play() { this.playing = true; return Promise.resolve(); }
    pause() { this.playing = false; }
    click() { this.onclick?.(); }
    remove() {}
  }
  const controls = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(m => [m[1]!, new Element()]));
  const get = (id: string) => controls.get(id)!;
  let download: Blob | undefined;
  let tick!: () => void;
  const created: Element[] = [];
  runInNewContext(script, {
    document: {
      getElementById: get,
      createElement() {
        const el = new Element();
        created.push(el);
        return el;
      },
    },
    Blob, Symbol,
    URL: {
      createObjectURL(item: unknown) {
        if (item instanceof Blob) download = item;
        return 'blob:local';
      },
      revokeObjectURL() {},
    },
    requestAnimationFrame(cb: () => void) { tick = cb; return 1; },
    cancelAnimationFrame() {}, setTimeout() {},
  });
  function select(id: string, name: string) {
    get(id + '-file').onchange({target: {files: [{name}]}});
    return created.at(-1)!;
  }
  return { get, select, update: () => tick(), download: () => download!.text() };
}

describe('offline motion preview', () => {
  it('follows the candidate, limits shorter clips, and corrects drift during slow playback', () => {
    const { get, select, update } = page();
    const old = select('previous', 'a.mp4');
    old.duration = 3;
    old.onloadeddata();
    const candidate = select('candidate', 'b.mp4');
    candidate.onloadeddata();
    const ref = select('reference', 'ref.webm');
    ref.onloadeddata();
    get('speed').value = '0.25';
    get('play').click();
    expect([old, candidate, ref].every(v => v.playing && v.playbackRate === 0.25)).toBe(true);
    candidate.currentTime = 4;
    update();
    expect([old.currentTime, ref.currentTime]).toEqual([3, 4]);
    candidate.currentTime = 4.01;
    ref.seeking = true;
    get('play').click();
    expect([candidate.currentTime, ref.currentTime]).toEqual([4.01, 4.01]);
    expect(get('sync').textContent).not.toBe('');
    ref.seeking = false;
    ref.onseeked();
    expect(get('sync').textContent).toBe('');
    get('fps').onchange({target: {value: '25'}});
    get('back').click();
    expect(candidate.currentTime).toBeCloseTo(3.97);
    expect([old, candidate, ref].some(v => v.playing)).toBe(false);
    get('seconds').value = '18';
    get('jump').click();
    expect(ref.currentTime).toBe(10);
  });

  it('keeps a still reference and saves timestamped notes without paths or media', async () => {
    const { get, select, download } = page();
    select('reference', 'goal.png').onload();
    expect(get('mark').disabled).toBe(true);
    select('candidate', 'take.mp4').onloadeddata();
    get('seconds').value = '6.1';
    get('jump').click();
    get('feedback').value = '  尻びれを確認  ';
    get('mark').click();
    get('close').click();
    get('save').click();
    expect(JSON.parse(await download())).toEqual({
      kind: 'motion-preview-notes',
      notes: [{seconds: 6.1, fps: 60, previous: null, candidate: 'take.mp4', reference: 'goal.png', feedback: '尻びれを確認'}],
    });
    get('notes').children[0]!.children[2]!.click();
    expect(get('save').disabled).toBe(true);
  });

  it('ignores a late load and retains the selected clip on a decode error', () => {
    const { get, select } = page();
    const stale = select('candidate', 'first.mp4');
    const active = select('candidate', 'second.mp4');
    active.onloadeddata();
    stale.onloadeddata();
    select('candidate', 'broken.mp4').onerror();
    get('next').click();
    expect(active.currentTime).toBeCloseTo(1 / 60);
    expect(stale.currentTime).toBe(0);
  });
});
