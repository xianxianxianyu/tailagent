import type { ComponentType } from 'react';
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import { TailAgentApp } from './components/TailAgentApp.tsx';
import { en, TAILAGENT_NS, zh, type TailAgentLocaleKey } from './locales.ts';
import { TailAgentClientStore } from './store.ts';
import './styles.css';

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    tailagent: TailAgentLocaleKey;
  }
}

interface SlotRegistrationOptions {
  readonly name: string;
  readonly id?: string;
  readonly key?: string;
  readonly order?: number;
  readonly locale?: string;
  readonly label?: () => string;
  readonly inject?: () => object;
}

interface TailAgentClientContext extends ClientContext {
  readonly slots: {
    inject(owner: string, install: () => unknown): unknown;
    register<P extends object>(options: SlotRegistrationOptions, component: ComponentType<P>): () => void;
  };
}

export const inject = ['slots', 'locale'];

function TailAgentNavIcon({ size = 16, active }: SidebarPanelIconOwnerProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="6.5" cy="12" r="2.5" />
      <circle cx="17.5" cy="6.5" r="2.5" />
      <circle cx="17.5" cy="17.5" r="2.5" />
      <path d="M8.8 10.9L15.2 7.6" />
      <path d="M8.8 13.1L15.2 16.4" />
    </svg>
  );
}

type UnreadBadgeProps = PropsRuntime<'sidebar.panellist.trailing'> & {
  readonly useUnreadTotal: SnapshotSelectorHook<number>;
};

function TailAgentUnreadBadge({ wide, useUnreadTotal }: UnreadBadgeProps) {
  const count = useUnreadTotal((n) => n);
  if (count <= 0) return null;
  if (!wide) {
    return <span className="ta-nav-unread-dot" aria-hidden="true" />;
  }
  return (
    <span className="ta-nav-unread-pill" aria-hidden="true">
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function apply(ctx: TailAgentClientContext): void {
  ctx.effect(() => ctx.locale.register(TAILAGENT_NS, { en, zh }), 'tailagent: dictionaries');
  const t = ctx.locale.bind(TAILAGENT_NS);

  const store = new TailAgentClientStore();
  ctx.effect(() => {
    store.start();
    return () => store.dispose();
  }, 'tailagent: client store & event stream');

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: TAILAGENT_NS,
        order: 15,
        locale: TAILAGENT_NS,
        label: () => t('nav.title'),
      },
      TailAgentNavIcon,
    ),
  );

  ctx.slots.inject('sidebar.panellist.trailing', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist.trailing',
        id: TAILAGENT_NS,
        inject: () => ({ hooks: { unreadTotal: store.unreadTotal } }),
      },
      TailAgentUnreadBadge,
    ),
  );

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: TAILAGENT_NS,
        locale: TAILAGENT_NS,
        inject: () => ({ store, hooks: { tailagent: store.observable } }),
      },
      TailAgentApp,
    ),
  );
}
