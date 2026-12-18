import { StyleProvider } from '@ant-design/cssinjs';
import { App as AntdApp, ConfigProvider } from 'antd';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { useLayoutEffect, useMemo } from 'react';
import type { ReactNode } from 'react';

import { useUiStore } from '../store/ui';
import { antdThemeConfig, bridgeCustomProperties } from './antd';

const ANTD_LOCALES = { zh: zhCN, en: enUS };

interface ThemeProviderProps {
  children: ReactNode;
}

/**
 * Single place where the app's theme (dark / light, zh / en) reaches Ant Design.
 *
 * `StyleProvider layer` puts antd's generated CSS into a cascade layer: the
 * app's own rules are unlayered and therefore keep winning wherever they still
 * describe a control, which is what lets the migration proceed screen by screen
 * instead of all at once.
 */
export function ThemeProvider({ children }: ThemeProviderProps) {
  const theme = useUiStore((state) => state.theme);
  const locale = useUiStore((state) => state.locale);

  const config = useMemo(() => antdThemeConfig(theme), [theme]);
  const customProperties = useMemo(() => bridgeCustomProperties(config), [config]);

  // A date picker's weekday header is dayjs's to name, not antd's: antd's locale
  // words the panel, dayjs words Su–Sa / 日–六. Both are switched together, so a
  // Chinese window never shows an English week.
  useLayoutEffect(() => {
    dayjs.locale(locale === 'zh' ? 'zh-cn' : 'en');
  }, [locale]);

  // app.css reads the accent, the danger red and the control height through
  // these, so nothing has to be written down twice. A layout effect, not a plain
  // one: antd regenerates its own styles during the commit, so writing these
  // after the paint would show one frame of new antd surfaces beside the old
  // accent — a colour flash on every theme switch.
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [property, value] of Object.entries(customProperties)) {
      root.style.setProperty(property, value);
    }
  }, [customProperties]);

  return (
    <StyleProvider layer>
      {/* antd pads two-character Chinese labels (取消 -> 取 消); the app's own
          typography is dense enough without it. */}
      <ConfigProvider
        theme={config}
        locale={ANTD_LOCALES[locale]}
        button={{ autoInsertSpace: false }}
      >
        {/* `component={false}` keeps antd's context without inserting a wrapper
            element, so the `#root > .app` height chain stays intact. */}
        <AntdApp component={false}>{children}</AntdApp>
      </ConfigProvider>
    </StyleProvider>
  );
}
