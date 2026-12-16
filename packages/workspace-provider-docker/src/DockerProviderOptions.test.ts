import { resolveDockerProviderOptions } from './DockerProviderOptions.js';

it('resolves socketPath from options, then unix DOCKER_HOST, then the Docker default', () => {
  expect(resolveDockerProviderOptions({}, {})).toEqual({
    socketPath: '/var/run/docker.sock',
    allowedMountRoots: [],
  });
  expect(
    resolveDockerProviderOptions({}, { DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }),
  ).toEqual({
    socketPath: '/run/user/1000/docker.sock',
    allowedMountRoots: [],
  });
  expect(
    resolveDockerProviderOptions(
      { socketPath: '/run/docker.sock' },
      { DOCKER_HOST: 'unix:///ignored.sock' },
    ),
  ).toEqual({
    socketPath: '/run/docker.sock',
    allowedMountRoots: [],
  });
});

it('rejects non-absolute socket paths, remote schemes, and relative mount roots', () => {
  expect(() => resolveDockerProviderOptions({ socketPath: 'docker.sock' }, {})).toThrow(
    'socketPath',
  );
  expect(() => resolveDockerProviderOptions({ socketPath: 'tcp://127.0.0.1:2375' }, {})).toThrow(
    'socketPath',
  );
  expect(() => resolveDockerProviderOptions({ allowedMountRoots: ['relative'] }, {})).toThrow(
    'allowedMountRoots',
  );
  expect(resolveDockerProviderOptions({ allowedMountRoots: ['/srv/a/', '/'] }, {})).toEqual({
    socketPath: '/var/run/docker.sock',
    allowedMountRoots: ['/srv/a', '/'],
  });
});
