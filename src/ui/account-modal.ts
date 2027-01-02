import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import { PROVIDER_LIST, getProvider } from '../core/providers/registry';
import { LANGUAGES, type TtsAccountConfig } from '../core/providers/types';
import {
  AZURE_OUTPUT_FORMATS,
  outputFormatFor,
  type AzureOutputFormat,
} from '../core/providers/azure';
import { importMimoReference } from '../core/providers/mimo-clone';
import { newAccount } from '../core/accounts';
import { formatBytes } from '../util/format';
import { randomId } from '../util/hash';
import { t } from '../i18n';

/**
 * 账号新建/编辑弹窗：供应商选择 + 供应商相关字段 + 测试连接（音色在播放器面板上按次选择）。
 * onPendingReferences：MiMo 克隆音色编辑过程中新建/替换/删除的参考音频哈希，弹窗关闭时
 * 交给宿主按保存后的全量账号回收（保存 → 仍在用的保留；取消 → 全部回收）。
 */
export class AccountModal extends Modal {
  private account: TtsAccountConfig;
  private readonly isEditing: boolean;
  private pendingReferenceHashes = new Set<string>();

  constructor(
    app: App,
    account: TtsAccountConfig | null,
    private onSave: (account: TtsAccountConfig) => void,
    private onPendingReferences?: (hashes: string[]) => void,
  ) {
    super(app);
    this.isEditing = account !== null;
    // 账号配置是纯 JSON 数据，JSON 克隆零平台风险
    this.account = account
      ? (JSON.parse(JSON.stringify(account)) as TtsAccountConfig)
      : newAccount(PROVIDER_LIST[0].id);
  }

  override onClose(): void {
    if (this.pendingReferenceHashes.size) {
      this.onPendingReferences?.([...this.pendingReferenceHashes]);
    }
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.titleEl.setText(
      this.isEditing ? t('account.modal-title-edit') : t('account.modal-title-new'),
    );
    this.renderForm();
  }

  private renderForm(): void {
    const body = this.contentEl;
    body.empty();

    new Setting(body).setName(t('account.provider')).addDropdown((d) => {
      for (const p of PROVIDER_LIST) {
        if (p.capabilities.direct) continue; // 系统语音不是账号
        d.addOption(p.id, p.name);
      }
      d.setValue(this.account.providerId);
      if (this.isEditing) {
        // 编辑已有账号时锁定供应商：切换供应商会生成新 id，导致该账号既有音频缓存失配
        d.setDisabled(true);
      } else {
        d.onChange((v) => {
          this.account = newAccount(v, { name: this.account.name });
          this.renderForm();
        });
      }
    });

    new Setting(body).setName(t('account.name')).addText((txt) =>
      txt.setValue(this.account.name).onChange((v) => {
        this.account.name = v;
      }),
    );

    const provider = getProvider(this.account.providerId);
    if (provider?.id === 'qwen3-tts' || provider?.id === 'openai-compatible') {
      new Setting(body)
        .setName(t('account.base-url'))
        .setDesc('http://host:port')
        .addText((txt) =>
          txt
            .setPlaceholder(
              provider?.id === 'qwen3-tts' ? 'http://127.0.0.1:8765' : 'http://127.0.0.1:8880',
            )
            .setValue(this.account.baseUrl ?? '')
            .onChange((v) => {
              this.account.baseUrl = v.trim();
            }),
        );
    }
    if (provider?.id === 'mimo') {
      new Setting(body)
        .setName(t('account.base-url'))
        .setDesc('api.xiaomimimo.com')
        .addText((txt) =>
          txt
            .setPlaceholder('api.xiaomimimo.com')
            .setValue(this.account.baseUrl ?? '')
            .onChange((v) => {
              this.account.baseUrl = v.trim();
            }),
        );
    }
    if (provider?.id === 'deepseek-tts') {
      new Setting(body)
        .setName(t('account.base-url'))
        .setDesc('https://api.deepseek.com')
        .addText((txt) =>
          txt
            .setPlaceholder('https://api.deepseek.com')
            .setValue(this.account.baseUrl ?? '')
            .onChange((v) => {
              this.account.baseUrl = v.trim();
            }),
        );
    }

    if (provider?.id !== 'qwen3-tts') {
      new Setting(body).setName(t('account.api-key')).addText((txt) => {
        txt.inputEl.type = 'password';
        txt.setValue(this.account.apiKey ?? '').onChange((v) => {
          this.account.apiKey = v.trim();
        });
      });
    }

    if (provider?.id === 'azure-tts') {
      new Setting(body)
        .setName(t('account.azure-region'))
        .setDesc(t('account.azure-region-desc'))
        .addText((txt) =>
          txt
            .setPlaceholder('eastus')
            .setValue(this.account.region ?? '')
            .onChange((v) => {
              this.account.region = v.trim();
            }),
        );

      // 输出格式：码率变 → extra 变 → 缓存键变 → 自动重新合成
      new Setting(body)
        .setName(t('account.azure-format'))
        .setDesc(t('account.azure-format-desc'))
        .addDropdown((d) => {
          const labels: Record<AzureOutputFormat, string> = {
            'audio-48khz-192kbitrate-mono-mp3': t('account.azure-format-192'),
            'audio-48khz-96kbitrate-mono-mp3': t('account.azure-format-96'),
            'audio-24khz-48kbitrate-mono-mp3': t('account.azure-format-48'),
          };
          for (const f of AZURE_OUTPUT_FORMATS) d.addOption(f, labels[f]);
          d.setValue(outputFormatFor(this.account));
          d.onChange((v) => {
            this.account.extra = { ...(this.account.extra ?? {}), outputFormat: v };
          });
        });
    }

    if (provider?.id === 'openai-compatible') {
      new Setting(body).setName(t('account.model-optional')).addText((txt) =>
        txt.setValue(this.account.model ?? '').onChange((v) => {
          this.account.model = v.trim();
        }),
      );
    }

    // OpenAI 兼容端点：支持自动发现音色 + 账号级自定义多音色 + 可选默认音色
    if (provider?.id === 'openai-compatible') {
      new Setting(body)
        .setName(t('account.voice-default-optional'))
        .setDesc(t('account.voice-default-desc'))
        .addText((txt) =>
          txt
            .setPlaceholder('alloy')
            .setValue(this.account.voice)
            .onChange((v) => {
              this.account.voice = v.trim();
            }),
        );

      new Setting(body)
        .setName(t('account.custom-voices-optional'))
        .setDesc(t('account.custom-voices-desc'))
        .addTextArea((ta) => {
          ta.inputEl.addClass('va-account-voices-input');
          ta.inputEl.rows = 4;
          ta.setPlaceholder(t('account.custom-voices-placeholder'))
            .setValue(this.account.extra?.['voices'] ?? '')
            .onChange((v) => {
              const nextExtra = { ...(this.account.extra ?? {}) };
              if (v.trim()) nextExtra['voices'] = v;
              else delete nextExtra['voices'];
              this.account.extra = Object.keys(nextExtra).length ? nextExtra : undefined;
            });
        });
    }

    // DeepSeek 按文本识别语种，没有语种参数。语言只进缓存键，露出来会让同一句再合成一次。
    if (provider?.id !== 'deepseek-tts') {
      new Setting(body).setName(t('account.language')).addDropdown((d) => {
        const labels: Record<string, string> = {
          Chinese: t('common.language.chinese'),
          English: t('common.language.english'),
          Japanese: t('common.language.japanese'),
          Korean: t('common.language.korean'),
          Auto: t('common.language.auto'),
        };
        for (const l of LANGUAGES) d.addOption(l, labels[l] ?? l);
        d.setValue(this.account.language);
        d.onChange((v) => {
          this.account.language = v;
        });
      });
    }

    // 预生成队列：并发与本地 TTS 标记
    new Setting(body)
      .setName(t('account.max-concurrency'))
      .setDesc(t('account.max-concurrency-desc'))
      .addText((txt) => {
        txt.inputEl.type = 'number';
        txt.inputEl.min = '1';
        txt.inputEl.max = '8';
        txt.setValue(String(this.account.maxConcurrency ?? 1));
        txt.onChange((v) => {
          const n = Math.min(8, Math.max(1, Math.floor(Number(v) || 1)));
          this.account.maxConcurrency = n;
        });
      });

    new Setting(body)
      .setName(t('account.local-tts'))
      .setDesc(t('account.local-tts-desc'))
      .addToggle((tg) =>
        tg.setValue(!!this.account.isLocalTts).onChange((v) => {
          this.account.isLocalTts = v;
        }),
      );

    if (provider?.id === 'mimo') {
      new Setting(body)
        .setName(t('account.style'))
        .setDesc(t('account.style-desc'))
        .addText((txt) =>
          txt.setValue(this.account.extra?.['style'] ?? '').onChange((v) => {
            this.account.extra = { ...(this.account.extra ?? {}), style: v };
          }),
        );

      this.renderMimoCloneVoices(body);
    }

    new Setting(body).addButton((b: ButtonComponent) =>
      b.setButtonText(t('account.test')).onClick(async () => {
        if (!provider?.checkHealth) return;
        b.setDisabled(true);
        const r = await provider.checkHealth(this.account);
        b.setDisabled(false);
        if (r.ok) {
          const msg =
            typeof r.discoveredVoices === 'number' && r.discoveredVoices > 0
              ? t('account.test-ok-voices', { n: r.discoveredVoices })
              : t('account.test-ok');
          new Notice(msg);
        } else {
          new Notice(`${t('account.test-fail')}：${r.message ?? ''}`);
        }
      }),
    );

    new Setting(body)
      .addButton((b: ButtonComponent) =>
        b
          .setCta()
          .setButtonText(t('account.save'))
          .onClick(() => {
            if (!this.account.name.trim()) {
              new Notice(t('account.name-required'));
              return;
            }
            // 克隆音色：名字去空白（留空回退显示 ID），删光了就不留空数组进 data.json
            if (this.account.cloneVoices) {
              this.account.cloneVoices = this.account.cloneVoices.map((v) => ({
                ...v,
                name: v.name.trim() || v.id,
              }));
              if (!this.account.cloneVoices.length) delete this.account.cloneVoices;
            }
            this.onSave(this.account);
            this.close();
          }),
      )
      .addButton((b: ButtonComponent) =>
        b.setButtonText(t('account.cancel')).onClick(() => this.close()),
      );
  }

  /**
   * MiMo 克隆音色：上传 mp3/wav 作为参考音频，每条一个可改名的音色。
   * 音频在选中文件时即解码处理并写入 IndexedDB（按内容哈希寻址，保存前不影响已生效的账号）；
   * 本次新建 / 替换 / 删除涉及的哈希记入 pendingReferenceHashes，弹窗关闭时由宿主回收。
   * 内置的官方示例克隆音色无需配置，已在音色列表里。
   */
  private renderMimoCloneVoices(body: HTMLElement): void {
    new Setting(body).setName(t('account.clone-voices')).setHeading();
    body.createDiv({ cls: 'va-setting-hint', text: t('account.clone-voices-desc') });

    for (const voice of this.account.cloneVoices ?? []) {
      new Setting(body)
        .setDesc(
          t('account.clone-meta', {
            sec: (voice.durationSec ?? 0).toFixed(1),
            size: formatBytes(voice.bytes ?? 0),
          }),
        )
        .addText((txt) => {
          txt.inputEl.addClass('va-account-clone-name');
          txt.setValue(voice.name).onChange((v) => {
            voice.name = v;
          });
        })
        .addButton((b) =>
          b.setButtonText(t('account.clone-replace')).onClick(() =>
            this.pickReferenceFile((file) => void this.importCloneVoice(voice.id, file)),
          ),
        )
        .addButton((b) =>
          b.setButtonText(t('account.clone-delete')).onClick(() => {
            this.pendingReferenceHashes.add(voice.hash);
            this.account.cloneVoices = (this.account.cloneVoices ?? []).filter(
              (v) => v.id !== voice.id,
            );
            this.renderForm();
          }),
        );
    }

    new Setting(body).addButton((b) =>
      b
        .setButtonText(t('account.clone-add'))
        .setCta()
        .onClick(() =>
          this.pickReferenceFile((file) => void this.importCloneVoice(null, file)),
        ),
    );
    body.createDiv({ cls: 'va-setting-hint', text: t('account.clone-builtin-hint') });
  }

  /** 弹出系统文件选择框（不挂到 DOM，取消选择也无需清理）。 */
  private pickReferenceFile(onPicked: (file: File) => void): void {
    const input = createEl('input', {
      type: 'file',
      attr: { accept: '.mp3,.wav,audio/mpeg,audio/wav' },
    });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) onPicked(file);
    });
    input.click();
  }

  /** 导入参考音频并写进工作副本：existingId 为空是新增，否则替换该音色的音频（名字不变）。 */
  private async importCloneVoice(existingId: string | null, file: File): Promise<void> {
    try {
      const record = await importMimoReference({
        name: file.name,
        bytes: await file.arrayBuffer(),
      });
      const audio = {
        hash: record.hash,
        durationSec: record.durationSec,
        bytes: record.bytes,
      };
      const list = [...(this.account.cloneVoices ?? [])];
      const idx = existingId ? list.findIndex((v) => v.id === existingId) : -1;
      if (idx >= 0) {
        this.pendingReferenceHashes.add(list[idx].hash);
        list[idx] = { ...list[idx], ...audio };
      } else {
        list.push({ id: randomId('clone'), name: file.name.replace(/\.[^.]+$/, ''), ...audio });
      }
      this.pendingReferenceHashes.add(record.hash);
      this.account.cloneVoices = list;
      new Notice(
        t('account.clone-imported', {
          sec: record.durationSec.toFixed(1),
          size: formatBytes(record.bytes),
        }),
      );
      this.renderForm();
    } catch (e) {
      new Notice(
        `${t('account.clone-import-failed')}：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
