(function (root) {
  'use strict';

  const PUNCT_CODE_MAP = {
    Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/',
    Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Backquote: '`', IntlBackslash: '\\'
  };

  const VALID_KEY_TOKENS = new Set([
    'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete',
    '-', '=', ',', '.', '/', ';', "'", '[', ']', '\\', '`'
  ]);

  function isValidKeyToken(token) {
    if (!token) return false;
    if (/^[A-Z]$/.test(token)) return true;
    if (/^[0-9]$/.test(token)) return true;
    if (/^num[0-9]$/.test(token)) return true;
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(token)) return true;
    return VALID_KEY_TOKENS.has(token);
  }

  function normalizeKeyToken(token) {
    if (!token) return null;
    const raw = String(token).trim();
    if (/^[a-zA-Z]$/.test(raw)) return raw.toUpperCase();
    if (/^[0-9]$/.test(raw)) return raw;
    if (/^num[0-9]$/i.test(raw)) return raw.toLowerCase();
    if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(raw)) return raw.toUpperCase();
    const special = {
      space: 'Space',
      arrowup: 'ArrowUp',
      arrowdown: 'ArrowDown',
      arrowleft: 'ArrowLeft',
      arrowright: 'ArrowRight',
      home: 'Home',
      end: 'End',
      pageup: 'PageUp',
      pagedown: 'PageDown',
      insert: 'Insert',
      delete: 'Delete'
    }[raw.toLowerCase()];
    if (special) return special;
    return VALID_KEY_TOKENS.has(raw) ? raw : null;
  }

  function codeToKeyToken(code) {
    if (!code) return null;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(6)}`;
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
    if (code === 'Space') return 'Space';
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete'].includes(code)) {
      return code;
    }
    return PUNCT_CODE_MAP[code] || null;
  }

  // 物理手位等价规则(左 Win / 右 Mac, 不分左右):
  //   Win Ctrl  <=> Mac Control => 规范名 Control
  //   Win Win   <=> Mac Option  => 规范名 OptionOrSuper
  //   Win Alt   <=> Mac Command => 规范名 CommandOrAlt
  //   Win Shift <=> Mac Shift   => 规范名 Shift
  function formatCanonicalModifiers(flags) {
    const mods = [];
    if (flags.control) mods.push('Control');
    if (flags.optionOrSuper) mods.push('OptionOrSuper');
    if (flags.commandOrAlt) mods.push('CommandOrAlt');
    if (flags.shift) mods.push('Shift');
    return mods;
  }

  function parseAccelerator(accelerator, platform) {
    if (!accelerator || typeof accelerator !== 'string') return null;
    const parts = accelerator.split('+').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) return null;
    const isMac = platform === 'darwin';
    let control = false;
    let optionOrSuper = false;
    let commandOrAlt = false;
    let shift = false;
    let key = null;

    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower === 'control' || lower === 'ctrl') {
        control = true;
      } else if (lower === 'optionorsuper') {
        optionOrSuper = true;
      } else if (lower === 'commandoralt') {
        commandOrAlt = true;
      } else if (lower === 'shift') {
        shift = true;
      } else if (lower === 'commandorcontrol' || lower === 'cmdorctrl') {
        if (isMac) commandOrAlt = true;
        else control = true;
      } else if (lower === 'command' || lower === 'cmd') {
        commandOrAlt = true;
      } else if (lower === 'super') {
        optionOrSuper = true;
      } else if (lower === 'option') {
        optionOrSuper = true;
      } else if (lower === 'alt') {
        if (isMac) optionOrSuper = true;
        else commandOrAlt = true;
      } else if (lower === 'meta') {
        if (isMac) commandOrAlt = true;
        else optionOrSuper = true;
      } else {
        const normalizedKey = normalizeKeyToken(part);
        if (!normalizedKey || key) return null;
        key = normalizedKey;
      }
    }

    if (!key || (!control && !optionOrSuper && !commandOrAlt && !shift)) return null;
    return { control, optionOrSuper, commandOrAlt, shift, key };
  }

  function normalizeAccelerator(accelerator, platform) {
    if (!accelerator) return '';
    const parsed = parseAccelerator(accelerator, platform);
    if (!parsed) return '';
    return [...formatCanonicalModifiers(parsed), parsed.key].join('+');
  }

  const ELECTRON_KEY_MAP = {
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right'
  };

  function toElectronAccelerator(accelerator, platform) {
    const parsed = parseAccelerator(accelerator, platform);
    if (!parsed) return '';
    const isMac = platform === 'darwin';
    const mods = [];
    if (parsed.control) mods.push('Control');
    if (parsed.optionOrSuper) mods.push(isMac ? 'Alt' : 'Super');
    if (parsed.commandOrAlt) mods.push(isMac ? 'Command' : 'Alt');
    if (parsed.shift) mods.push('Shift');
    return [...mods, ELECTRON_KEY_MAP[parsed.key] || parsed.key].join('+');
  }

  function displayAccelerator(accelerator, isMac) {
    if (!accelerator) return '未设置';
    const parsed = parseAccelerator(accelerator, isMac ? 'darwin' : 'win32');
    if (!parsed) return String(accelerator);
    const mods = [];
    if (isMac) {
      if (parsed.control) mods.push('Control');
      if (parsed.optionOrSuper) mods.push('Option');
      if (parsed.commandOrAlt) mods.push('Command');
    } else {
      if (parsed.control) mods.push('Ctrl');
      if (parsed.optionOrSuper) mods.push('Win');
      if (parsed.commandOrAlt) mods.push('Alt');
    }
    if (parsed.shift) mods.push('Shift');
    return [...mods, parsed.key].join('+');
  }

  function recordKeyboardEvent(event, isMac) {
    if (!event) return null;
    const key = codeToKeyToken(event.code || '');
    if (!isValidKeyToken(key)) return null;
    const flags = {
      control: Boolean(event.ctrlKey),
      optionOrSuper: Boolean(isMac ? event.altKey : event.metaKey),
      commandOrAlt: Boolean(isMac ? event.metaKey : event.altKey),
      shift: Boolean(event.shiftKey)
    };
    const mods = formatCanonicalModifiers(flags);
    if (mods.length === 0) return null;
    return [...mods, key].join('+');
  }

  function inputToCanonical(input, platform) {
    if (!input || input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return null;
    const key = codeToKeyToken(input.code || '') || normalizeKeyToken(input.key);
    if (!key) return null;
    const isMac = platform === 'darwin';
    return {
      control: Boolean(input.control),
      optionOrSuper: Boolean(isMac ? input.alt : input.meta),
      commandOrAlt: Boolean(isMac ? input.meta : input.alt),
      shift: Boolean(input.shift),
      key: key.toLowerCase()
    };
  }

  function acceleratorToCanonical(accelerator, platform) {
    const parsed = parseAccelerator(accelerator, platform);
    if (!parsed) return null;
    return {
      control: parsed.control,
      optionOrSuper: parsed.optionOrSuper,
      commandOrAlt: parsed.commandOrAlt,
      shift: parsed.shift,
      key: parsed.key.toLowerCase()
    };
  }

  function canonicalMatches(a, b) {
    return Boolean(
      a && b &&
      a.control === b.control &&
      a.optionOrSuper === b.optionOrSuper &&
      a.commandOrAlt === b.commandOrAlt &&
      a.shift === b.shift &&
      a.key === b.key
    );
  }

  function migrateHotkeyConfig(config, platform) {
    if (!config || typeof config !== 'object') return false;
    let changed = false;
    for (const field of ['switcherHotkey', 'showAppHotkey', 'sidebarHotkey', 'foldInactiveHotkey']) {
      if (typeof config[field] === 'string' && config[field]) {
        const next = normalizeAccelerator(config[field], platform);
        if (next && next !== config[field]) {
          config[field] = next;
          changed = true;
        }
      }
    }
    if (config.siteHotkeys && typeof config.siteHotkeys === 'object') {
      for (const [id, value] of Object.entries(config.siteHotkeys)) {
        if (typeof value === 'string' && value) {
          const next = normalizeAccelerator(value, platform);
          if (next && next !== value) {
            config.siteHotkeys[id] = next;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  const api = {
    normalizeAccelerator,
    toElectronAccelerator,
    displayAccelerator,
    recordKeyboardEvent,
    inputToCanonical,
    acceleratorToCanonical,
    canonicalMatches,
    migrateHotkeyConfig
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatBoxHotkeys = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
