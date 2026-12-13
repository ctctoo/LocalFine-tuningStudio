export const ERROR_CODES = {
  FT_E1001: { code: 'FT-E1001', http: 404, message: '命令不存在' },
  FT_E1002: { code: 'FT-E1002', http: 504, message: '命令超时' },
  FT_E1101: { code: 'FT-E1101', http: 412, message: 'Python 解释器不可用' },
  FT_E1102: { code: 'FT-E1102', http: 412, message: 'uv 不可用，已降级 venv' },
  FT_E1103: { code: 'FT-E1103', http: 500, message: '环境创建失败' },
  FT_E1104: { code: 'FT-E1104', http: 500, message: '依赖安装失败' },
  FT_E1105: { code: 'FT-E1105', http: 500, message: '环境完整性检查失败' },
  FT_E1201: { code: 'FT-E1201', http: 412, message: 'WSL 不可用或无发行版' },
  FT_E1202: { code: 'FT-E1202', http: 500, message: 'WSL 命令执行失败' },
  FT_E1203: { code: 'FT-E1203', http: 400, message: '路径映射失败' },
  FT_E2001: { code: 'FT-E2001', http: 409, message: '非法任务状态跃迁' },
  FT_E2002: { code: 'FT-E2002', http: 500, message: '训练启动失败' },
  FT_E2003: { code: 'FT-E2003', http: 404, message: '检查点不存在或不可恢复' },
  FT_E3001: { code: 'FT-E3001', http: 400, message: '数据集格式非法' },
  FT_E4001: { code: 'FT-E4001', http: 400, message: '模型目录不符合 Hugging Face 格式' },
  FT_E4003: { code: 'FT-E4003', http: 400, message: '当前引擎无法加载该模型架构（不可训练）' },
  FT_E5001: { code: 'FT-E5001', http: 500, message: '协议版本不兼容' },
  FT_E5002: { code: 'FT-E5002', http: 500, message: '事件 schema 校验失败' },
  FT_E5003: { code: 'FT-E5003', http: 500, message: 'Worker 意外退出' },
  FT_E5004: { code: 'FT-E5004', http: 504, message: 'Worker 握手超时' },
  FT_E9001: { code: 'FT-E9001', http: 403, message: '路径越权' },
  FT_E9002: { code: 'FT-E9002', http: 500, message: '内部错误' },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export class FtError extends Error {
  readonly code: ErrorCode;
  readonly detail?: string;

  constructor(code: ErrorCode, message?: string, detail?: string) {
    super(message ?? ERROR_CODES[code].message);
    this.name = 'FtError';
    this.code = code;
    this.detail = detail;
  }

  get httpStatus(): number {
    return ERROR_CODES[this.code].http;
  }

  toJSON(): { code: string; message: string; detail?: string } {
    return { code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) };
  }
}

export function isFtError(e: unknown): e is FtError {
  return e instanceof FtError;
}

export function httpStatusOf(code: string): number {
  const entry = (ERROR_CODES as Record<string, { http: number }>)[code];
  return entry?.http ?? 500;
}
