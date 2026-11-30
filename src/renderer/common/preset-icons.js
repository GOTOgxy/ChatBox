// 预制图标:线条图形生成 SVG data URL,与上传图片走同一条 site.icon 管线
// (侧边栏 / 快捷竖条 / 切换面板都是 <img>,托盘用固定 png 不受影响)。
// 浅色底自动换深色线条,避免白图标落在白颜色上看不见。
const PRESET_ICONS = [
  { key: 'chat', name: '对话', svg: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' },
  { key: 'robot', name: '机器人', svg: '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V5"/><circle cx="12" cy="4" r="1"/><path d="M9 13v2M15 13v2"/>' },
  { key: 'sparkle', name: '星芒', svg: '<path d="M12 3l1.9 5.8L20 12l-6.1 3.2L12 21l-1.9-5.8L4 12l6.1-3.2z"/>' },
  { key: 'bolt', name: '闪电', svg: '<path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>' },
  { key: 'globe', name: '地球', svg: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>' },
  { key: 'code', name: '代码', svg: '<path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>' },
  { key: 'terminal', name: '终端', svg: '<path d="M4 17l6-5-6-5M12 19h8"/>' },
  { key: 'book', name: '阅读', svg: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>' },
  { key: 'rocket', name: '火箭', svg: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>' },
  { key: 'cube', name: '魔方', svg: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.3 7l8.7 5 8.7-5M12 22V12"/>' },
  { key: 'flame', name: '火焰', svg: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>' },
  { key: 'heart', name: '心形', svg: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>' }
];

function presetNearWhite(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!match) return false;
  const value = parseInt(match[1], 16);
  return ((value >> 16) & 255) > 235 && ((value >> 8) & 255) > 235 && (value & 255) > 235;
}

function presetIconSvg(key, ink) {
  const preset = PRESET_ICONS.find((item) => item.key === key);
  if (!preset) return '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${ink}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${preset.svg}</svg>`;
}

function presetIconUrl(key, color) {
  const svg = presetIconSvg(key, presetNearWhite(color) ? '#1f2328' : '#ffffff');
  return svg ? `data:image/svg+xml,${encodeURIComponent(svg)}` : '';
}

// 重开配置时认回"当前用的是哪个预制":base64 与百分号编码两种存储形态都认。
function matchPresetIcon(icon) {
  if (!icon || !icon.startsWith('data:image/svg+xml')) return null;
  let svgText = '';
  try {
    const payload = icon.slice(icon.indexOf(',') + 1);
    svgText = icon.includes(';base64,') ? atob(payload) : decodeURIComponent(payload);
  } catch {
    return null;
  }
  for (const preset of PRESET_ICONS) {
    for (const ink of ['#ffffff', '#1f2328']) {
      if (svgText === presetIconSvg(preset.key, ink)) return preset.key;
    }
  }
  return null;
}

// 主进程(修复迁移)与渲染进程共用同一份预制表。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PRESET_ICONS, presetIconSvg, presetIconUrl, matchPresetIcon };
}