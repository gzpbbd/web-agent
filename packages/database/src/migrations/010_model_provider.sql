-- =====================================================================
--  web-agent · v10 模型按厂商归集
--  admin_models 增加 provider（config/model-providers.json 的 id）；
--  旧的模型按 base_url 归到对应厂商，其余标记 custom。
-- =====================================================================

ALTER TABLE admin_models ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'custom';

UPDATE admin_models SET provider = 'deepseek'
WHERE provider = 'custom' AND lower(base_url) LIKE '%deepseek%';
UPDATE admin_models SET provider = 'bigmodel-coding'
WHERE provider = 'custom' AND lower(base_url) LIKE '%bigmodel.cn/api/coding%';
UPDATE admin_models SET provider = 'bigmodel'
WHERE provider = 'custom' AND lower(base_url) LIKE '%bigmodel.cn%';
UPDATE admin_models SET provider = 'dashscope'
WHERE provider = 'custom' AND lower(base_url) LIKE '%dashscope%';
UPDATE admin_models SET provider = 'kimi'
WHERE provider = 'custom' AND lower(base_url) LIKE '%moonshot%';
UPDATE admin_models SET provider = 'siliconflow'
WHERE provider = 'custom' AND lower(base_url) LIKE '%siliconflow%';
UPDATE admin_models SET provider = 'openrouter'
WHERE provider = 'custom' AND lower(base_url) LIKE '%openrouter%';
UPDATE admin_models SET provider = 'openai'
WHERE provider = 'custom' AND lower(base_url) LIKE '%api.openai.com%';

CREATE INDEX IF NOT EXISTS admin_models_user_provider_idx ON admin_models (user_id, provider);

COMMENT ON COLUMN public.admin_models.provider IS
  '模型所属厂商：config/model-providers.json 的 preset id（deepseek / bigmodel / bigmodel-coding / … / custom）。';
