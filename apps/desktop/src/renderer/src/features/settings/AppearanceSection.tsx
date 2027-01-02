import { useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import { DEFAULT_FONT_SIZES, fontSizeOptions, isFontSize } from '../../../../shared/fontSizes'
import { Select } from '../../components/primitives'
import {
  DEFAULT_RESOURCE_REFRESH_SECONDS,
  DEFAULT_SESSION_PREVIEW_COUNT,
  GLASS_TRANSPARENCY_STEP,
  LEGIBLE_GLASS_TRANSPARENCY,
  MAX_GLASS_TRANSPARENCY,
  RESOURCE_REFRESH_SECONDS,
  SESSION_PREVIEW_COUNTS,
  isResourceRefreshSeconds,
  isSessionPreviewCount,
  isSettingsMaterial,
} from '../../../../shared/backendApi'
import { PercentSlider, Segmented, SettingRow, SettingsDisclosure, SettingsGroup, Switch } from './fields'
import { SearchSelect } from '../../components/SearchSelect'
import { applyMaterial } from '../../lib/glass'
import { readLocalFontFamilies, type LocalFontFamily } from './localFonts'
import { DENSITY_OPTIONS, FONT_SIZE_SETTINGS, MATERIAL_OPTIONS, THEME_OPTIONS, isSettingsDensity, isSettingsTheme, settingText } from './settingsModel'
import { useSettings } from './settingsStore'

const genericFontFamilies = [
  { name: '', label: t('默认字体'), monospace: true },
  { name: 'sans-serif', label: t('无衬线字体'), monospace: false },
  { name: 'serif', label: t('衬线字体'), monospace: false },
  { name: 'monospace', label: t('等宽字体'), monospace: true },
]

const sessionPreviewOptions = SESSION_PREVIEW_COUNTS.map((count) => ({
  value: String(count),
  label: count === DEFAULT_SESSION_PREVIEW_COUNT ? t('{count}（默认）', { count }) : String(count),
}))

const resourceRefreshOptions = RESOURCE_REFRESH_SECONDS.map((seconds) => ({
  value: String(seconds),
  label: seconds === DEFAULT_RESOURCE_REFRESH_SECONDS ? t('{count} 秒（默认）', { count: seconds }) : t('{count} 秒', { count: seconds }),
}))

export function AppearanceSection({ visible, searching }: { visible: (itemId: string) => boolean; searching: boolean }) {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const fontSizes = FONT_SIZE_SETTINGS.filter(({ id }) => visible(id))
  const [localFonts, setLocalFonts] = useState<LocalFontFamily[]>([])
  const loadingFonts = useRef(false)

  const openFontList = () => {
    if (localFonts.length || loadingFonts.current) return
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
    return Array.from(options, ([value, label]) => ({ value, label }))
  }

  const changedFonts = FONT_SIZE_SETTINGS.filter(({ id, familyId }) =>
    general[id] !== DEFAULT_FONT_SIZES[id] || (familyId && general[familyId] !== '')).length

  return (
    <div>
      {visible('theme') && (
        <SettingRow {...settingText('theme')}>
          <Segmented
            ariaLabel={settingText('theme').title}
            value={general.theme}
            options={THEME_OPTIONS}
            onChange={(value) => {
              if (isSettingsTheme(value)) void update({ general: { theme: value } })
            }}
          />
        </SettingRow>
      )}

      {visible('material') && (
        <SettingRow {...settingText('material')}>
          <Segmented
            ariaLabel={settingText('material').title}
            value={general.material}
            options={MATERIAL_OPTIONS}
            onChange={(value) => {
              if (isSettingsMaterial(value)) void update({ general: { material: value } })
            }}
          />
        </SettingRow>
      )}
      {visible('material') && general.material === 'glass' && (
        <SettingRow title={t('玻璃透明度')}
          description={t('超过 {limit}% 后，后方内容较亮或较杂时，菜单和弹窗里的文字可能看不清。', { limit: LEGIBLE_GLASS_TRANSPARENCY })}>
          <PercentSlider
            label={t('玻璃透明度')}
            value={general.glassTransparency}
            max={MAX_GLASS_TRANSPARENCY}
            step={GLASS_TRANSPARENCY_STEP}
            onPreview={(value) => applyMaterial('glass', value)}
            onChange={(value) => void update({ general: { glassTransparency: value } })}
          />
        </SettingRow>
      )}

      {visible('density') && (
        <SettingRow {...settingText('density')}>
          <Segmented
            ariaLabel={settingText('density').title}
            value={general.density}
            options={DENSITY_OPTIONS}
            onChange={(value) => {
              if (isSettingsDensity(value)) void update({ general: { density: value } })
            }}
          />
        </SettingRow>
      )}

      {(visible('showTurnDelivery') || visible('showViewedImages') || visible('inlineHtml')) && (
        <SettingsGroup title={t('对话显示')}>
          {visible('showTurnDelivery') && (
            <SettingRow {...settingText('showTurnDelivery')} controlClassName="sm:w-auto">
              <Switch
                label={settingText('showTurnDelivery').title}
                checked={general.showTurnDelivery}
                onChange={(value) => void update({ general: { showTurnDelivery: value } })}
              />
            </SettingRow>
          )}
          {visible('showViewedImages') && (
            <SettingRow {...settingText('showViewedImages')} controlClassName="sm:w-auto">
              <Switch
                label={settingText('showViewedImages').title}
                checked={general.showViewedImages}
                onChange={(value) => void update({ general: { showViewedImages: value } })}
              />
            </SettingRow>
          )}
          {visible('inlineHtml') && (
            <SettingRow {...settingText('inlineHtml')} controlClassName="sm:w-auto">
              <Switch
                label={settingText('inlineHtml').title}
                checked={general.inlineHtml}
                onChange={(value) => void update({ general: { inlineHtml: value } })}
              />
            </SettingRow>
          )}
        </SettingsGroup>
      )}

      {(visible('sessionPreviewCount') || visible('showResourceMetrics') || visible('resourceRefreshSeconds')) && (
        <SettingsGroup title={t('侧栏与底栏')}>
          {visible('sessionPreviewCount') && (
            <SettingRow {...settingText('sessionPreviewCount')}>
              <Select
                aria-label={settingText('sessionPreviewCount').title}
                value={String(general.sessionPreviewCount)}
                options={sessionPreviewOptions}
                onValueChange={(value) => {
                  const count = Number(value)
                  if (isSessionPreviewCount(count)) void update({ general: { sessionPreviewCount: count } })
                }}
              />
            </SettingRow>
          )}
          {visible('showResourceMetrics') && (
            <SettingRow {...settingText('showResourceMetrics')} controlClassName="sm:w-auto">
              <Switch
                label={settingText('showResourceMetrics').title}
                checked={general.showResourceMetrics}
                onChange={(value) => void update({ general: { showResourceMetrics: value } })}
              />
            </SettingRow>
          )}
          {visible('resourceRefreshSeconds') && (searching || general.showResourceMetrics) && (
            <SettingRow {...settingText('resourceRefreshSeconds')}>
              <Select
                aria-label={settingText('resourceRefreshSeconds').title}
                value={String(general.resourceRefreshSeconds)}
                options={resourceRefreshOptions}
                disabled={!general.showResourceMetrics}
                onValueChange={(value) => {
                  const seconds = Number(value)
                  if (isResourceRefreshSeconds(seconds)) void update({ general: { resourceRefreshSeconds: seconds } })
                }}
              />
            </SettingRow>
          )}
        </SettingsGroup>
      )}

      {fontSizes.length > 0 && (
        <SettingsDisclosure heading forceOpen={searching} title={t('字体与字号')}
          summary={changedFonts ? t('已调整 {count} 处', { count: changedFonts }) : t('均为默认')}>
          {fontSizes.map(({ id, title, area, familyId, familyTitle, description }) => {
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
            // 行标题只写作用区域；有字体选择时左为字体、右为字号，两个控件的读屏名称各自说明用途。
            return (
              <SettingRow key={id} title={area} description={description} controlClassName={familyId ? 'sm:w-80' : 'sm:w-36'}>
                {familyId ? (
                  <div className="grid w-full grid-cols-[minmax(0,1fr)_9rem] gap-2">
                    <SearchSelect
                      searchLabel={t('搜索字体')}
                      searchPlaceholder={t('搜索字体…')}
                      emptyText={t('没有匹配的字体')}
                      align="end"
                      contentClassName="w-68"
                      label={familyTitle}
                      value={general[familyId]}
                      options={fontOptions(general[familyId], familyId === 'terminalFontFamily')}
                      onOpen={openFontList}
                      onValueChange={(value) => void update({ general: { [familyId]: value } })}
                    />
                    {sizeSelect}
                  </div>
                ) : sizeSelect}
              </SettingRow>
            )
          })}
        </SettingsDisclosure>
      )}
    </div>
  )
}
