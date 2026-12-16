import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import WorkspaceDefinitionForm from './WorkspaceDefinitionForm.vue';

const docker = {
  name: 'docker',
  kind: 'docker',
  capabilities: {
    static: false,
    create: true,
    destroy: true,
    start: true,
    stop: true,
    fs: true,
    exec: true,
    processes: true,
    interactive: true,
    tty: true,
  },
};

it('creates a Docker definition with basic fields and managed mount row', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('node:22-slim');
  await wrapper.get('[data-test="docker-workspace-path"]').setValue('/work');
  await wrapper.get('[data-test="docker-pull-policy"]').setValue('always');
  await wrapper.get('[data-test="docker-network-mode"]').setValue('bridge');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('/data');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toEqual({
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral',
    spec: { image: 'node:22-slim' },
    providers: {
      docker: {
        config: {
          workspacePath: '/work',
          pullPolicy: 'always',
          mounts: [{ type: 'volume', target: '/data' }],
          network: { mode: 'bridge' },
        },
      },
    },
    defaultProvider: 'docker',
  });
});

it('adds/removes mount rows and supports custom networks and container network mode', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('img');
  await wrapper.get('[data-test="docker-network-mode"]').setValue('custom');
  await wrapper.get('[data-test="docker-network-name"]').setValue('backend');
  await wrapper.get('[data-test="docker-add-mount"]').trigger('click');
  await wrapper.get('[data-test="docker-remove-mount-0"]').trigger('click');
  // The added row is now index 0 after removing the original row.
  await wrapper.get('[data-test="docker-mount-type-0"]').setValue('bind');
  await wrapper.get('[data-test="docker-mount-source-0"]').setValue('/srv/data');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('/reference');
  await wrapper.get('[data-test="docker-mount-readonly-0"]').setValue(true);
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({
    providers: {
      docker: {
        config: {
          network: { mode: 'custom', networks: [{ name: 'backend' }] },
          mounts: [{ type: 'bind', source: '/srv/data', target: '/reference', readOnly: true }],
        },
      },
    },
  });

  await wrapper.get('[data-test="docker-network-mode"]').setValue('container');
  await wrapper.get('[data-test="docker-container-target"]').setValue('other');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.at(-1)?.[0]).toMatchObject({
    providers: { docker: { config: { network: { mode: 'container:other' } } } },
  });
});

it('blocks invalid Docker form values with a visible message', async () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false },
  });
  await wrapper.get('[data-test="definition-name-input"]').setValue('Dev');
  await wrapper.get('[data-test="definition-id"]').setValue('dev');
  await wrapper.get('[data-test="definition-image"]').setValue('img');
  await wrapper.get('[data-test="docker-mount-target-0"]').setValue('relative');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(wrapper.emitted('save')).toBeUndefined();
  expect(wrapper.get('[data-test="definition-error"]').text()).toContain('mount');
});

it('labels Docker providers as Docker container in the provider picker', () => {
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: {
      providers: [
        {
          name: 'local',
          kind: 'local',
          capabilities: {
            static: true,
            create: false,
            destroy: false,
            start: false,
            stop: false,
            fs: true,
            exec: false,
            interactive: false,
            tty: false,
          },
        },
        docker,
      ],
      busy: false,
    },
  });
  const options = wrapper.findAll('select option').map((option) => option.text());
  expect(options.some((text) => text.includes('Docker container'))).toBe(true);
});

it('preserves advanced Docker config and override fields when editing', async () => {
  const initial = {
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral' as const,
    spec: { image: 'old', env: { NODE_ENV: 'development' } },
    providers: {
      docker: {
        spec: { image: 'old', root: '/app', env: { NODE_ENV: 'development' } },
        config: {
          workspacePath: '/work',
          pullPolicy: 'never' as const,
          shell: { program: '/bin/bash', args: ['-lc'] },
          privileged: true,
          mounts: [{ type: 'volume' as const, name: 'cache', target: '/cache' }],
          network: {
            mode: 'custom' as const,
            hostname: 'devbox',
            dns: ['1.1.1.1'],
            networks: [{ name: 'backend', aliases: ['workspace'] }],
          },
        },
      },
    },
    defaultProvider: 'docker',
  };
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false, initial },
  });
  expect((wrapper.get('[data-test="definition-image"]').element as HTMLInputElement).value).toBe(
    'old',
  );
  expect(wrapper.find('select option[value="docker"]').exists()).toBe(false);
  await wrapper.get('[data-test="definition-image"]').setValue('new');
  await wrapper.get('[data-test="docker-pull-policy"]').setValue('always');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({
    id: 'dev',
    spec: { image: 'new', env: { NODE_ENV: 'development' } },
    providers: {
      docker: {
        spec: { image: 'new', root: '/app', env: { NODE_ENV: 'development' } },
        config: {
          workspacePath: '/work',
          pullPolicy: 'always',
          shell: { program: '/bin/bash', args: ['-lc'] },
          privileged: true,
          mounts: [{ type: 'volume', name: 'cache', target: '/cache' }],
          network: {
            mode: 'custom',
            hostname: 'devbox',
            dns: ['1.1.1.1'],
            networks: [{ name: 'backend', aliases: ['workspace'] }],
          },
        },
      },
    },
  });
});

it('preserves trailing custom network attachments when editing another Docker field', async () => {
  const initial = {
    id: 'dev',
    name: 'Dev',
    lifecycle: 'ephemeral' as const,
    spec: { image: 'old' },
    providers: {
      docker: {
        config: {
          workspacePath: '/workspace',
          pullPolicy: 'missing' as const,
          mounts: [{ type: 'volume' as const, target: '/workspace' }],
          network: {
            mode: 'custom' as const,
            networks: [
              { name: 'backend', aliases: ['workspace'] },
              { name: 'monitoring', ipv4Address: '172.20.0.10', aliases: ['metrics'] },
              { name: 'admin' },
            ],
          },
        },
      },
    },
    defaultProvider: 'docker',
  };
  const wrapper = mount(WorkspaceDefinitionForm, {
    props: { providers: [docker], busy: false, initial },
  });
  await wrapper.get('[data-test="definition-image"]').setValue('new');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({
    spec: { image: 'new' },
    providers: {
      docker: {
        config: {
          network: {
            mode: 'custom',
            networks: [
              { name: 'backend', aliases: ['workspace'] },
              { name: 'monitoring', ipv4Address: '172.20.0.10', aliases: ['metrics'] },
              { name: 'admin' },
            ],
          },
        },
      },
    },
  });
});
