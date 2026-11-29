applyTheme('dark');
window.chatbox.onThemeUpdate(({ theme }) => applyTheme(theme));
document.getElementById('corner-settings').addEventListener('click', () => window.chatbox.openSettings());