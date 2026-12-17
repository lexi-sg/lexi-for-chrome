const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'msi', 'msix', 'msixbundle', 'msp', 'com', 'scr', 'pif', 'cpl', 'dll', 'sys',
  'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'cjs', 'wsf', 'wsh', 'hta',
  'jar', 'apk', 'aab', 'xapk', 'appx', 'appxbundle', 'ipa',
  'dmg', 'pkg', 'mpkg', 'app', 'command', 'workflow',
  'sh', 'bash', 'zsh', 'csh', 'ksh', 'run', 'bin', 'deb', 'rpm', 'appimage',
  'reg', 'lnk', 'url', 'scf', 'inf', 'gadget', 'application', 'xbap', 'msc', 'crx', 'py', 'pyw',
]);

const EXECUTABLE_MIMES = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-ms-installer',
  'application/x-msi',
  'application/x-ms-application',
  'application/x-ms-shortcut',
  'application/vnd.microsoft.portable-executable',
  'application/x-dosexec',
  'application/x-executable',
  'application/x-elf',
  'application/x-mach-binary',
  'application/x-sh',
  'application/x-shellscript',
  'text/x-shellscript',
  'application/x-csh',
  'application/x-bat',
  'application/x-msdos-batch',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/javascript',
  'text/ecmascript',
  'text/vbscript',
  'application/x-vbscript',
  'application/hta',
  'application/java-archive',
  'application/x-java-archive',
  'application/vnd.android.package-archive',
  'application/x-apple-diskimage',
  'application/x-newton-compatible-pkg',
  'application/vnd.apple.installer+xml',
  'application/x-debian-package',
  'application/vnd.debian.binary-package',
  'application/x-rpm',
  'application/x-redhat-package-manager',
  'application/x-chrome-extension',
  'text/x-python',
  'application/x-python-code',
]);

export function urlFileName(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const last = parsed.pathname.split('/').filter(Boolean).pop() || '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function pathBaseName(filePath) {
  return String(filePath || '').split(/[\\/]/).pop();
}

export function fileExtension(name) {
  const base = pathBaseName(name).trim().replace(/[.\s]+$/, '');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function isExecutableName(name) {
  return EXECUTABLE_EXTENSIONS.has(fileExtension(name));
}

export function isExecutableMime(mime) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  return EXECUTABLE_MIMES.has(type);
}

export function executableRefusal(name) {
  const label = name ? `“${name}”` : 'That file';
  return `${label} is a program or script, and Lexi never downloads programs or scripts. Ask the user to download it themselves if they really want it.`;
}
