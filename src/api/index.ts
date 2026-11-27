import { request } from "./request";
import { engine } from "../modules/oidc/engine";

export type UploadUrlResponse = {
  result: {
    objectKey: string;
    preSignedURL: string;
    imgUrl: string;
  };
  id: number;
  exception: string;
  status: string;
  isCanceled: boolean;
  isCompleted: boolean;
  isCompletedSuccessfully: boolean;
  creationOptions: number;
  asyncState: null;
  isFaulted: boolean;
};

export function getPdfUploadUrl(): Promise<UploadUrlResponse> {
  return request({
    url: `/pdf-upload-url`,
  });
}

type UploadPdfRequest = {
  uploadUrl: string;
  file: File;
};

export function uploadPdf(data: UploadPdfRequest) {
  const current = engine();
  const lease = current.session.capture();
  return current.api.file(data.uploadUrl, "PUT", lease.signal, data.file);
}

export function downloadPdf(url: string) {
  const current = engine();
  const lease = current.session.capture();
  return current.api.file(url, "GET", lease.signal);
}


type CreateTranslateTaskRequest = {
  objectKey: string;
  pdfOptions: {
    conversion_formats: {
      html: boolean;
    };
  };
  fileName: string;
  // 目标语言
  targetLanguage: string;
  // 翻译服务
  requestModel: string;
  // 兼容模式
  enhance_compatibility: boolean;
  // OCR 解决方案
  OCRWorkaround: boolean;
  // 是否
  autoEnableOcrWorkAround: boolean;
  // 自动提取术语
  autoExtractGlossary: boolean;
  // 禁用富文本翻译
  disable_rich_text_translate: boolean;
  // 字体
  primaryFontFamily: string;
  // 双语对照显示方式
  dual_mode: string;
  // 自定义系统提示词
  customSystemPrompt: string | null;
  // 布局模型ID
  layout_model_id: string;
};

export function createTranslateTask(
  data: CreateTranslateTaskRequest,
): Promise<string> {
  return request({
    url: "/backend-babel-pdf",
    method: "POST",
    body: data,
  });
}

type GetTranslatePdfCountRequest = {
  objectKey: string;
};

export function getTranslatePdfCount(
  data: GetTranslatePdfCountRequest,
): Promise<string> {
  return request({
    url: `/pdf-count`,
    method: "POST",
    body: data,
  });
}

type GetTranslateStatusRequest = {
  pdfId: string;
};

type GetTranslateStatusResponse = {
  overall_progress: number;
  currentStageName: string;
  status: string;
  message: string;
  num_pages: number;
};

export function getTranslateStatus(
  data: GetTranslateStatusRequest,
): Promise<GetTranslateStatusResponse> {
  return request({
    url: `/pdf/${data.pdfId}/process`,
  });
}

type GetTranslatePdfResultRequest = {
  pdfId: string;
};

type GetTranslatePdfResultResponse = {
  translationOnlyPdfOssUrl: string;
  translationDualPdfOssUrl: string;
  waterMask: boolean;
  monoFileUrl: string;
};

export function getTranslatePdfResult(
  data: GetTranslatePdfResultRequest,
): Promise<GetTranslatePdfResultResponse> {
  return request({
    url: `/pdf/${data.pdfId}/temp-url`,
  });
}

type GetRecordListRequest = {
  page?: number;
  pageSize?: number;
};

type GetRecordListResponse = {
  total: number;
  list: {
    createTime: string;
    fileName: string;
    pdfStatus: string;
    recordId: string;
    pageCount: number;
    consumed: boolean;
    backendStatus: string;
    isWaterMark: boolean;
    sourceLanguage?: string;
    targetLanguage: string;
    errMsg?: string;
    detailStatus?: string;
  }[];
};

export function getRecordList(
  params: GetRecordListRequest,
): Promise<GetRecordListResponse> {
  return request({
    url: `/pdf/record-list`,
    params,
  });
}

export default {
  getPdfUploadUrl,
  createTranslateTask,
  getTranslatePdfCount,
  getTranslateStatus,
  getTranslatePdfResult,
  getRecordList,
  uploadPdf,
  downloadPdf,
};
