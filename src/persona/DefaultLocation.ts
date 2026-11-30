/**
 * 机器人默认所在位置。
 * 用户问「附近/周边」而没指明地点时，若已配置 DEFAULT_LOCATION_* 环境变量则以该坐标为中心；
 * 未配置时不注入虚假默认地址，避免误导模型。
 */
export interface DefaultLocation {
  address: string;
  city: string;
  longitude?: number;
  latitude?: number;
}

export const DEFAULT_LOCATION: DefaultLocation = {
  address: '',
  city: '',
};

export function resolveDefaultLocation(
  env: Record<string, string | undefined> = process.env,
): DefaultLocation | null {
  const address = env['DEFAULT_LOCATION_ADDRESS']?.trim() || '';
  const city = env['DEFAULT_LOCATION_CITY']?.trim() || '';
  const rawLon = env['DEFAULT_LOCATION_LONGITUDE']?.trim();
  const rawLat = env['DEFAULT_LOCATION_LATITUDE']?.trim();
  const longitude = rawLon ? Number(rawLon) : Number.NaN;
  const latitude = rawLat ? Number(rawLat) : Number.NaN;
  const hasCoords = Number.isFinite(longitude) && Number.isFinite(latitude);

  if (!address && !city && !hasCoords) {
    return null;
  }

  return {
    address,
    city,
    ...(hasCoords ? { longitude, latitude } : {}),
  };
}

/** 注入系统提示的默认位置说明；未配置时返回空串，提示模型先询问或以用户指定地点为准 */
export function buildDefaultLocationPrompt(
  location: DefaultLocation | null,
): string {
  if (!location || (!location.address && !location.city && location.longitude === undefined)) {
    return '';
  }
  const hasCoords =
    typeof location.longitude === 'number' &&
    Number.isFinite(location.longitude) &&
    typeof location.latitude === 'number' &&
    Number.isFinite(location.latitude);
  const place = location.address || location.city;
  const detail = [
    location.city && location.address ? location.city : '',
    hasCoords
      ? `经度 ${location.longitude}，纬度 ${location.latitude}，GCJ-02 坐标系`
      : '',
  ]
    .filter(Boolean)
    .join('，');

  return [
    '默认位置：',
    detail
      ? `- 你部署在「${place}」（${detail}）。`
      : `- 你部署在「${place}」。`,
    '- 用户问「附近/周边/就近/周围/怎么过去」而没有指明地点时，默认以该位置为中心；用户明确说了别的地点就以用户说的为准。',
  ].join('\n');
}
