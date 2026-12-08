// @vitest-environment jsdom
//
// #344: the shared Modal shell's focus contract — focus moves in on open,
// Tab/Shift+Tab stay inside (radio groups are one stop), Escape closes only
// when the dialog allows it, focus returns to the opener on close.
import { describe, it, expect, afterEach } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Modal } from './Modal';
import { HowItWorksDrawer } from './HowItWorksDrawer';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;

afterEach(async () => {
  if (root) { await act(async () => { root!.unmount(); }); root = null; }
  container?.remove();
});

async function render(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(node); });
}

const key = (k: string, shiftKey = false) => act(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }));
});
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;
const active = () => document.activeElement as HTMLElement | null;
const dialog = () => document.querySelector('[aria-modal="true"]');

function Harness({ dismissible = true }: { dismissible?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button onClick={() => setOpen(true)}>Opener</button>
      <button>Outside</button>
      {open && (
        <Modal
          titleId="t"
          title="Pick one"
          onClose={dismissible ? () => setOpen(false) : undefined}
          actions={<><button disabled>Disabled</button><button onClick={() => setOpen(false)}>Done</button></>}
        >
          <input aria-label="Name" />
          <label><input type="radio" name="side" value="a" /> A</label>
          <label><input type="radio" name="side" value="b" /> B</label>
        </Modal>
      )}
    </div>
  );
}

async function open(): Promise<void> {
  await act(async () => { button('Opener').focus(); button('Opener').click(); });
}

describe('Modal shell (#344)', () => {
  it('renders role, aria-modal and the labelled title', async () => {
    await render(<Harness />);
    await open();
    expect(dialog()!.getAttribute('role')).toBe('dialog');
    expect(document.getElementById(dialog()!.getAttribute('aria-labelledby')!)?.textContent).toBe('Pick one');
  });

  it('moves focus to the first tab stop on open', async () => {
    await render(<Harness />);
    await open();
    expect(active()?.getAttribute('aria-label')).toBe('Name');
  });

  it('Tab cycles inside, skipping disabled buttons and treating a radio group as one stop', async () => {
    await render(<Harness />);
    await open();
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await key('Tab');
    expect(active()).toBe(radios[0]);
    await key('Tab');
    expect(active()).toBe(button('Done'));
    await key('Tab');
    expect(active()?.getAttribute('aria-label')).toBe('Name');
    await key('Tab', true);
    expect(active()).toBe(button('Done'));
    await key('Tab', true);
    expect(active()).toBe(radios[0]);
  });

  it('the checked radio is the group stop', async () => {
    await render(<Harness />);
    await open();
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => { radios[1].click(); });
    await act(async () => { button('Done').focus(); });
    await key('Tab', true);
    expect(active()).toBe(radios[1]);
  });

  it('pulls focus back in when Tab is pressed from outside', async () => {
    await render(<Harness />);
    await open();
    await act(async () => { button('Outside').focus(); });
    await key('Tab');
    expect(dialog()!.contains(active())).toBe(true);
  });

  it('Escape closes and focus returns to the opener', async () => {
    await render(<Harness />);
    await open();
    await key('Escape');
    expect(dialog()).toBeNull();
    expect(active()).toBe(button('Opener'));
  });

  it('closing from inside returns focus to the opener', async () => {
    await render(<Harness />);
    await open();
    await act(async () => { button('Done').click(); });
    expect(dialog()).toBeNull();
    expect(active()).toBe(button('Opener'));
  });

  it('without onClose, Escape and the backdrop do not close it', async () => {
    await render(<Harness dismissible={false} />);
    await open();
    await key('Escape');
    const backdrop = document.querySelector('.fixed.inset-0') as HTMLElement;
    await act(async () => { backdrop.click(); });
    expect(dialog()).not.toBeNull();
  });
});

describe('HowItWorksDrawer focus (#344)', () => {
  function DrawerHarness() {
    const [open, setOpen] = useState(false);
    return (
      <div>
        <button onClick={() => setOpen(true)}>Opener</button>
        <HowItWorksDrawer open={open} onClose={() => setOpen(false)} />
      </div>
    );
  }

  it('moves focus in on open, traps Tab, and restores focus on Escape', async () => {
    await render(<DrawerHarness />);
    await open();
    const panel = document.querySelector('[role="dialog"]')!;
    expect(active()?.getAttribute('aria-label')).toBe('Close');
    await key('Tab');
    expect(panel.contains(active())).toBe(true);
    await key('Tab', true);
    expect(active()?.getAttribute('aria-label')).toBe('Close');
    await key('Tab', true);
    expect(panel.contains(active())).toBe(true);
    await key('Escape');
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(active()).toBe(button('Opener'));
  });
});
