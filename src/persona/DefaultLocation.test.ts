import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCATION,
  buildDefaultLocationPrompt,
  resolveDefaultLocation,
} from './DefaultLocation.js';

describe('resolveDefaultLocation', () => {
  it('未配置环境变量时返回 null，不注入虚假默认坐标', () => {
    expect(DEFAULT_LOCATION.address).toBe('');
    expect(resolveDefaultLocation({})).toBeNull();
    expect(buildDefaultLocationPrompt(null)).toBe('');
  });

  it('环境变量覆盖地址与坐标', () => {
    const location = resolveDefaultLocation({
      DEFAULT_LOCATION_ADDRESS: '北京市朝阳区望京SOHO',
      DEFAULT_LOCATION_CITY: '北京市',
      DEFAULT_LOCATION_LONGITUDE: '116.470293',
      DEFAULT_LOCATION_LATITUDE: '39.996171',
    });
    expect(location).not.toBeNull();
    expect(location!.address).toBe('北京市朝阳区望京SOHO');
    expect(location!.longitude).toBeCloseTo(116.470293, 6);
    expect(location!.latitude).toBeCloseTo(39.996171, 6);
  });

  it('坐标非法时忽略坐标但保留地址', () => {
    const location = resolveDefaultLocation({
      DEFAULT_LOCATION_ADDRESS: '某市某区示例大厦',
      DEFAULT_LOCATION_LONGITUDE: 'not-a-number',
    });
    expect(location).toEqual({
      address: '某市某区示例大厦',
      city: '',
    });
  });
});

describe('buildDefaultLocationPrompt', () => {
  it('提示里带地址与坐标，并说明未指明地点时用默认位置', () => {
    const prompt = buildDefaultLocationPrompt({
      address: '北京市朝阳区望京SOHO',
      city: '北京市',
      longitude: 116.470293,
      latitude: 39.996171,
    });
    expect(prompt).toContain('北京市朝阳区望京SOHO');
    expect(prompt).toContain('116.470293');
    expect(prompt).toContain('39.996171');
    expect(prompt).toContain('附近/周边');
  });
});
