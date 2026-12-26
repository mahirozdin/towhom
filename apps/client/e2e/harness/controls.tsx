// SPDX-License-Identifier: AGPL-3.0-only
// The controls page (P22.01b): every control of src/design/controls and every plain class of src/design/css/base.ts in
// every state. The class `hover` shows a control as if the pointer were over it. Query: theme, contrast, density, dir,
// textScale, motion, locale.
import { type ReactNode, StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance, buildLayoutStylesheet, buildStylesheet } from '../../src/design';
import { Icon } from '../../src/design/Icon';
import { AccountDot, Avatar } from '../../src/design/controls/Avatar';
import { DateTimeFields } from '../../src/design/controls/DateTimeFields';
import { Dialog } from '../../src/design/controls/Dialog';
import { Field } from '../../src/design/controls/Field';
import { IconButton } from '../../src/design/controls/IconButton';
import { Menu } from '../../src/design/controls/Menu';
import { Badge, Notice } from '../../src/design/controls/Notice';
import { SearchMenu } from '../../src/design/controls/SearchMenu';
import { Skeleton } from '../../src/design/controls/Skeleton';
import { Switch } from '../../src/design/controls/Switch';
import * as icons from '../../src/design/icons/entry';
import { archive, folder, star, trash2 } from '../../src/design/icons/mail';
import type { Locale } from '../../src/i18n';
import { I18nProvider } from '../../src/i18n/I18nProvider';
import '../../src/i18n/all';

const params = new URLSearchParams(globalThis.location.search);
const locale: Locale = params.get('locale') === 'tr' ? 'tr' : 'en';
applyAppearance(document.documentElement, {
  theme: params.get('theme') === 'dark' ? 'dark' : 'light',
  contrast: params.get('contrast') === 'more' ? 'more' : 'standard',
  density: params.get('density') === 'compact' ? 'compact' : 'comfortable',
  motion: params.get('motion') === 'full' ? 'full' : 'reduced',
  textScale: Number(params.get('textScale') ?? '1'),
});
document.documentElement.dir = params.get('dir') === 'rtl' ? 'rtl' : 'ltr';
document.documentElement.lang = locale;

const FOLDERS = ['Gelen Kutusu', 'Teklifler', 'İstanbul', 'Şirket / Raporlar'].map((label, i) => ({ key: `f${i}`, label, icon: folder }));
const NAMES = ['Ada', 'Ayşe Yılmaz', 'Can Öz', '田中 太郎', 'billing@example.com', 'Selin Kaya'];
const nothing = () => undefined;

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      <div className="row">{children}</div>
    </section>
  );
}

function Layers() {
  const [open, setOpen] = useState<'menu' | 'search' | 'dialog' | null>(null);
  const [date, setDate] = useState({ date: '2026-12-26', clock: '09:00' });
  const menu = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const toggle = (what: 'menu' | 'search') => () => setOpen((o) => (o === what ? null : what));
  const close = () => setOpen(null);
  return (
    <Group title="Layers">
      <span className="menu-layer">
        <button type="button" id="open-menu" className="btn btn-secondary" ref={menu} aria-haspopup="menu" aria-expanded={open === 'menu'} onClick={toggle('menu')}>Menu</button>
        <Menu open={open === 'menu'} onClose={close} opener={menu} label="Menu" entries={[
          { key: 'archive', label: 'Archive', icon: archive, keys: 'E', onSelect: nothing },
          { key: 'folder', label: 'Move to a folder', hint: 'Opens a list', icon: folder, onSelect: nothing },
          'separator',
          { key: 'delete', label: 'Delete', icon: trash2, disabled: true, onSelect: nothing },
          { key: 'day', label: 'By day', checked: true, onSelect: nothing },
          { key: 'sender', label: 'By sender', checked: false, onSelect: nothing },
        ]} />
      </span>
      <span className="menu-layer">
        <button type="button" id="open-search" className="btn btn-secondary" ref={search} aria-haspopup="listbox" aria-expanded={open === 'search'} onClick={toggle('search')}>Search menu</button>
        <SearchMenu open={open === 'search'} onClose={close} opener={search} label="Move to a folder" placeholder="Find a folder" empty="No folder with this name." options={FOLDERS} onSelect={nothing} />
      </span>
      <button type="button" id="open-dialog" className="btn btn-secondary" onClick={() => setOpen('dialog')}>Dialog</button>
      {open === 'dialog' ? (
        <Dialog title="When should it come back?" onClose={close} actions={(
          <>
            <button type="button" className="btn btn-secondary" onClick={close}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={close}>Snooze</button>
          </>
        )}>
          <DateTimeFields id="snooze" value={date} onChange={setDate} />
        </Dialog>
      ) : null}
    </Group>
  );
}

function Controls() {
  const [on, setOn] = useState(true);
  return (
    <main id="app-root" data-seeded="true">
      <h1 id="workspace-list-title" tabIndex={-1}>Controls</h1>
      <Layers />
      <Group title="Buttons">
        {['primary', 'secondary', 'quiet', 'danger', 'link'].map((kind) => (
          <span key={kind} className="row">
            <button type="button" className={`btn btn-${kind}`}>{kind}</button>
            <button type="button" className={`btn btn-${kind} hover`}>hover</button>
            <button type="button" className={`btn btn-${kind}`} disabled>disabled</button>
          </span>
        ))}
        <button type="button" className="btn btn-primary" aria-busy="true" disabled><Icon of={icons.loaderCircle} className="spin" />Connecting…</button>
        <span className="btn-split">
          <button type="button" className="btn btn-primary">Send</button>
          <button type="button" className="btn btn-primary" aria-label="Send later"><Icon of={icons.chevronRight} /></button>
        </span>
      </Group>
      <Group title="Icon buttons">
        <IconButton id="with-tooltip" icon={archive} label="Archive" keys="E" />
        <IconButton icon={archive} label="Archive, hover" className="hover" />
        <IconButton icon={star} label="Star" pressed={false} />
        <IconButton icon={star} label="Star, pressed" pressed />
        <IconButton icon={archive} label="Archive, busy" busy />
        <IconButton icon={archive} label="Archive, disabled" disabled />
      </Group>
      <Group title="Fields">
        <Field label="Default" hint="A hint under the field">{(p) => <input {...p} className="input" placeholder="Placeholder" />}</Field>
        <Field label="Invalid" error="This address is not reachable.">{(p) => <input {...p} className="input" defaultValue="mail.example" />}</Field>
        <Field label="Read-only">{(p) => <input {...p} className="input" readOnly value="https://mail.example.org" />}</Field>
        <Field label="Disabled">{(p) => <input {...p} className="input" disabled />}</Field>
        <Field label="Choice">{(p) => <select {...p} className="input"><option>ayse@example.com</option><option>satis@example.org</option></select>}</Field>
        <Field label="Longer text">{(p) => <textarea {...p} className="input" rows={2} defaultValue="Merhaba" />}</Field>
        <DateTimeFields id="past" value={{ date: '2026-12-24', clock: '09:00' }} onChange={nothing} error="Choose a time in the future." />
      </Group>
      <Group title="Choices">
        <label className="check-row"><input type="checkbox" className="checkbox" />Checkbox</label>
        <label className="check-row"><input type="checkbox" className="checkbox" defaultChecked />Checked</label>
        <label className="check-row"><input type="checkbox" className="checkbox" defaultChecked disabled />Disabled</label>
        <label className="check-row"><input type="radio" name="radio" className="radio" />Radio</label>
        <label className="check-row"><input type="radio" name="radio" className="radio" defaultChecked />Chosen</label>
        <Switch checked={!on} onChange={(v) => setOn(!v)} aria-label="Off" />
        <Switch checked={on} onChange={setOn} aria-label="On" />
        <Switch checked onChange={nothing} disabled aria-label="On, disabled" />
      </Group>
      <Group title="Notices and badges">
        <Notice action={<button type="button" className="btn btn-link">Load images</button>}>Images are not loaded.</Notice>
        <Notice tone="warning"><b>The sender may not be who they appear to be.</b> Check the address.</Notice>
        <Notice tone="danger" action={<button type="button" className="btn btn-secondary">Try again</button>}>The message was not sent.</Notice>
        <Badge>Draft</Badge>
        <Badge tone="warning" icon={icons.triangleAlert}>Waiting</Badge>
        <Badge tone="danger" icon={icons.circleAlert}>Needs sign-in</Badge>
        <Badge tone="success" icon={icons.circleCheck}>Verified</Badge>
      </Group>
      <Group title="Names">
        {NAMES.map((name, i) => <span key={name} className="row"><Avatar name={name} small={i % 2 === 1} /><AccountDot index={i} />{name}</span>)}
      </Group>
      <Group title="Icons">{Object.entries(icons).map(([name, icon]) => <Icon key={name} of={icon} />)}</Group>
      <Skeleton label="Loading messages" />
    </main>
  );
}

const style = document.createElement('style');
style.textContent = `${buildStylesheet()}${buildLayoutStylesheet()}
#app-root { display: grid; gap: 1.5rem; padding: 1.5rem; background: var(--color-bg); }
#app-root section, #app-root .field { min-inline-size: 0; }
#app-root h2 { margin-block-end: 0.75rem; font-weight: 600; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }`;
document.head.append(style);
const container = document.getElementById('root');
if (!container) throw new Error('#root element missing');
createRoot(container).render(
  <StrictMode>
    <I18nProvider locale={locale}><Controls /></I18nProvider>
  </StrictMode>,
);
