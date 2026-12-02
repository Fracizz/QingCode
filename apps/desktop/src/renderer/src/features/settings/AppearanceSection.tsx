import { useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import { DEFAULT_FONT_SIZES, fontSizeOptions, isFontSize } from '../../../../shared/fontSizes'
import { Select } from '../../components/primitives'
import { Segmented, SettingRow } from './fields'
import { readLocalFontFamilies, type LocalFontFamily } from './localFonts'
import { DENSITY_OPTIONS, FONT_SIZE_SETTINGS, THEME_OPTIONS, isSettingsDensity, isSettingsTheme } from './settingsModel'
import { useSettings } from './settingsStore'

const genericFontFamilies = [
  { name: '', label: t('默认字体'), monospace: true },
  { name: 'sans-serif', label: t('无衬线字体'), monospace: false },
  { name: 'serif', label: t('衬线字体'), monospace: false },
  { name: 'monospace', label: t('等宽字体'), monospace: true },
]

export function AppearanceSection({ visible }: { visible: (itemId: string) => boolean }) {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const fontSizes = FONT_SIZE_SETTINGS.filter(({ id }) => visible(id))
  const [localFonts, setLocalFonts] = useState<LocalFontFamily[]>([])
  const loadingFonts = useRef(false)

  const openFontList = (open: boolean) => {
    if (!open || localFonts.length || loadingFonts.current) return
    loadingFonts.current = true
    // 在打开菜单的手势中读取本机字体。接口不可用时仍能选通用字体。
    void readLocalFontFamilies().then(setLocalFonts, () => {}).finally(() => {
      loadingFonts.current = false
    })
  }

  const fontOptions = (selected: string, monospaceOnly: boolean) => {
    const options = new Map<string, string>()
    for (const font of genericFontFamilies) {
      if (!monospaceOnly || font.monospace) options.set(font.name, font.label)
    }
    for (const font of localFonts) {
      if ((!monospaceOnly || font.monospace) && !options.has(font.name)) options.set(font.name, font.name)
    }
    if (selected && !options.has(selected)) options.set(selected, selected)
    return Array.from(options, ([name, label]) => ({ value: `font:${name}`, label }))
  }

  return (
    <div>
      {visible('density') && (
        <SettingRow
          title={t('界面密度')}
          description={t('紧凑模式缩小界面间距，字体大小可单独调整。')}
        >
          <Segmented
            ariaLabel={t('界面密度')}
            value={general.density}
            options={DENSITY_OPTIONS}
            onChange={(value) => {
              if (isSettingsDensity(value)) void update({ general: { density: value } })
            }}
          />
        </SettingRow>
      )}

      {visible('theme') && (
        <SettingRow title={t('主题')} description={t('深色为默认；灰色整体抬亮一档，浅色为白底。立即生效。')}>
          <Segmented
            ariaLabel={t('主题')}
            value={general.theme}
            options={THEME_OPTIONS}
            onChange={(value) => {
              if (isSettingsTheme(value)) void update({ general: { theme: value } })
            }}
          />
        </SettingRow>
      )}

      {fontSizes.length > 0 && (
        <section className="mt-6">
          <h3 className="mb-2 text-ui-lg font-semibold">{t('字体与字号')}</h3>
          {fontSizes.map(({ id, title, familyId, familyTitle, description }) => {
            const sizeSelect = (
              <Select
                aria-label={title}
                value={String(general[id])}
                options={fontSizeOptions(id).map((size) => ({
                  value: String(size),
                  label: size === DEFAULT_FONT_SIZES[id] ? t('{size} px（默认）', { size }) : `${size} px`,
                }))}
                onValueChange={(value) => {
                  const size = Number(value)
                  if (isFontSize(id, size)) void update({ general: { [id]: size } })
                }}
              />
            )
            return (
              <SettingRow key={id} title={familyTitle ?? title} description={description} controlClassName={familyId ? 'sm:w-80' : 'sm:w-36'}>
                {familyId ? (
                  <div className="grid grid-cols-[minmax(0,1fr)_9rem] gap-2">
                    <Select
                      aria-label={familyTitle}
                      value={`font:${general[familyId]}`}
                      options={fontOptions(general[familyId], familyId === 'terminalFontFamily')}
                      onOpenChange={openFontList}
                      onValueChange={(value) => void update({ general: { [familyId]: value.slice('font:'.length) } })}
                    />
                    {sizeSelect}
                  </div>
                ) : sizeSelect}
              </SettingRow>
            )
          })}
        </section>
      )}
    </div>
  )
}
