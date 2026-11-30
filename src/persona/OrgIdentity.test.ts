import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../memory/ContextAssembler.js';
import {
  buildOrgIdentityPrompt,
  DEFAULT_ADMIN_NAME,
  DEFAULT_ORG_NAME,
  resolveOrgIdentity,
} from './OrgIdentity.js';

describe('OrgIdentity', () => {
  it('默认组织与管理员使用中性占位符', () => {
    expect(resolveOrgIdentity({})).toEqual({
      orgName: DEFAULT_ORG_NAME,
      adminName: DEFAULT_ADMIN_NAME,
    });
    expect(DEFAULT_ORG_NAME).toBe('本企业组织');
    expect(DEFAULT_ADMIN_NAME).toBe('系统管理员');
  });

  it('环境变量可覆盖组织、管理员与企业知识库名称', () => {
    expect(
      resolveOrgIdentity({
        ORG_NAME: ' 某科技公司 ',
        BOT_ADMIN_NAME: 'Alice',
        ENTERPRISE_KB_NAME: '内部知识助手',
      }),
    ).toEqual({
      orgName: '某科技公司',
      adminName: 'Alice',
      enterpriseKbName: '内部知识助手',
    });
  });

  it('提示词包含组织、管理员与主动指引', () => {
    const prompt = buildOrgIdentityPrompt(
      resolveOrgIdentity({
        ORG_NAME: '示例企业',
        BOT_ADMIN_NAME: 'Alice',
      }),
    );
    expect(prompt).toContain('示例企业');
    expect(prompt).toContain('联系管理员 Alice');
    expect(prompt).toContain('内部员工/同事');
    expect(prompt).toContain('严禁站在外部求职');
  });

  it('系统提示默认携带组织与管理员信息，且未配置位置时不注入硬编码坐标', () => {
    const prevOrg = process.env.ORG_NAME;
    const prevAdmin = process.env.BOT_ADMIN_NAME;
    const prevAddr = process.env.DEFAULT_LOCATION_ADDRESS;
    const prevCity = process.env.DEFAULT_LOCATION_CITY;
    const prevLon = process.env.DEFAULT_LOCATION_LONGITUDE;
    const prevLat = process.env.DEFAULT_LOCATION_LATITUDE;
    delete process.env.ORG_NAME;
    delete process.env.BOT_ADMIN_NAME;
    delete process.env.DEFAULT_LOCATION_ADDRESS;
    delete process.env.DEFAULT_LOCATION_CITY;
    delete process.env.DEFAULT_LOCATION_LONGITUDE;
    delete process.env.DEFAULT_LOCATION_LATITUDE;
    try {
      const prompt = buildSystemPrompt({
        name: '小助手',
        rolePrompt: 'r',
        speakingStyle: 's',
      });
      expect(prompt).toContain(DEFAULT_ADMIN_NAME);
      expect(prompt).toContain(DEFAULT_ORG_NAME);
      expect(prompt).not.toContain('默认位置：');
    } finally {
      if (prevOrg !== undefined) process.env.ORG_NAME = prevOrg;
      if (prevAdmin !== undefined) process.env.BOT_ADMIN_NAME = prevAdmin;
      if (prevAddr !== undefined) process.env.DEFAULT_LOCATION_ADDRESS = prevAddr;
      if (prevCity !== undefined) process.env.DEFAULT_LOCATION_CITY = prevCity;
      if (prevLon !== undefined) process.env.DEFAULT_LOCATION_LONGITUDE = prevLon;
      if (prevLat !== undefined) process.env.DEFAULT_LOCATION_LATITUDE = prevLat;
    }
  });

  it('配置默认位置环境变量后系统提示携带默认位置', () => {
    const prevAddr = process.env.DEFAULT_LOCATION_ADDRESS;
    const prevCity = process.env.DEFAULT_LOCATION_CITY;
    process.env.DEFAULT_LOCATION_ADDRESS = '某市某区示例大厦';
    process.env.DEFAULT_LOCATION_CITY = '某市';
    try {
      const prompt = buildSystemPrompt({
        name: '小助手',
        rolePrompt: 'r',
        speakingStyle: 's',
      });
      expect(prompt).toContain('某市某区示例大厦');
      expect(prompt).toContain('默认位置：');
    } finally {
      if (prevAddr === undefined) delete process.env.DEFAULT_LOCATION_ADDRESS;
      else process.env.DEFAULT_LOCATION_ADDRESS = prevAddr;
      if (prevCity === undefined) delete process.env.DEFAULT_LOCATION_CITY;
      else process.env.DEFAULT_LOCATION_CITY = prevCity;
    }
  });
});
