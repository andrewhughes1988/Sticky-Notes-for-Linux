import { useEffect, useState } from 'react';
import type { AppTheme } from '../../shared/types';

function systemPrefersDark(): boolean {
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

/** Whether the app theme (Settings → Dark mode, or the system theme) is dark. */
export function useAppDark(): boolean {
  const [theme, setTheme] = useState<AppTheme>('system');
  const [systemDark, setSystemDark] = useState(systemPrefersDark);

  useEffect(() => {
    let active = true;
    window.stickyNotesAPI
      .getTheme()
      .then((value) => {
        if (active) setTheme(value);
      })
      .catch(() => {});
    const unsubscribe = window.stickyNotesAPI.onSettingsChanged((key, value) => {
      if (key === 'theme' && (value === 'system' || value === 'light' || value === 'dark')) {
        setTheme(value);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mql) return;
    const onChange = () => setSystemDark(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return theme === 'dark' || (theme === 'system' && systemDark);
}
