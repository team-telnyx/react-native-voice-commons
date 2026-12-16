import { PermissionsAndroid, Platform } from 'react-native';
import { ensureMicrophonePermission } from '../../src/internal/mic-permission';

const permissionsAndroid = PermissionsAndroid as unknown as {
  check: jest.Mock;
  request: jest.Mock;
};

const checkMock = permissionsAndroid.check;
const requestMock = permissionsAndroid.request;

const setPlatform = (os: string) => {
  (Platform as unknown as { OS: string }).OS = os;
};

describe('ensureMicrophonePermission', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    checkMock.mockReset();
    requestMock.mockReset();
  });

  afterEach(() => {
    setPlatform('ios');
    jest.restoreAllMocks();
  });

  it('resolves true on iOS without touching the permission APIs', async () => {
    setPlatform('ios');

    await expect(ensureMicrophonePermission()).resolves.toBe(true);
    expect(checkMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('resolves true on Android when the permission is already granted', async () => {
    setPlatform('android');
    checkMock.mockResolvedValue(true);

    await expect(ensureMicrophonePermission()).resolves.toBe(true);
    expect(checkMock).toHaveBeenCalledWith('android.permission.RECORD_AUDIO');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('requests the permission on Android when it is not granted yet', async () => {
    setPlatform('android');
    checkMock.mockResolvedValue(false);
    requestMock.mockResolvedValue('granted');

    await expect(ensureMicrophonePermission()).resolves.toBe(true);
    expect(requestMock).toHaveBeenCalledWith('android.permission.RECORD_AUDIO');
  });

  it('resolves false on Android when the user denies the request', async () => {
    setPlatform('android');
    checkMock.mockResolvedValue(false);
    requestMock.mockResolvedValue('denied');

    await expect(ensureMicrophonePermission()).resolves.toBe(false);
  });

  it('resolves false on Android when the permission APIs throw', async () => {
    setPlatform('android');
    checkMock.mockRejectedValue(new Error('bridge unavailable'));

    await expect(ensureMicrophonePermission()).resolves.toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });
});
