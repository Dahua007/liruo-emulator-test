'use strict';
/**
 * 短信发送可插拔适配层。
 *
 * 环境变量 SMS_PROVIDER：
 *   未配置 / 'dev'  默认关闭发码：直接抛 50302，验证码不生成落库、不写日志。
 *                   仅本地调试可显式设 SMS_DEV_MODE=1 开启开发模式（验证码写日志
 *                   并标注 [DEV-SMS]）；生产环境禁止设置 SMS_DEV_MODE。
 *   'tencent'       腾讯云短信（SendSms，TC3-HMAC-SHA256 签名，纯 axios 实现，无需 SDK）
 *   'aliyun'        阿里云短信（Dysmsapi SendSms，RPC 签名，纯 axios 实现，无需 SDK）
 *
 * 腾讯云所需环境变量：
 *   TENCENT_SMS_SECRET_ID / TENCENT_SMS_SECRET_KEY
 *   TENCENT_SMS_SDK_APP_ID（短信应用 SdkAppId）
 *   TENCENT_SMS_SIGN_NAME（已审核签名，如「礼若」）
 *   TENCENT_SMS_TEMPLATE_ID（已审核模板 ID，模板变量顺序约定为 {1}=验证码 {2}=有效分钟数）
 *   TENCENT_SMS_REGION（可选，默认 ap-guangzhou；国际短信请按腾讯云文档选区）
 * 阿里云所需环境变量：
 *   ALIYUN_SMS_ACCESS_KEY_ID / ALIYUN_SMS_ACCESS_KEY_SECRET
 *   ALIYUN_SMS_SIGN_NAME（已审核签名）
 *   ALIYUN_SMS_TEMPLATE_CODE（已审核模板 CODE，模板变量约定 {"code":"..."}，
 *                             如模板含分钟变量请在 ALIYUN_SMS_TEMPLATE_MIN_PARAM 指定变量名）
 *
 * 注意：两家模板/签名都需先在各自控制台审核通过；国际号码（非 +86）需开通国际短信。
 * 本文件只负责「把码发出去」，验证码的生成/过期/限频在 routes/appAuth.js。
 */
const crypto = require('crypto');
const axios = require('axios');

class SmsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 业务错误码，如 50302
    this.status = 503;
  }
}

function provider() {
  return (process.env.SMS_PROVIDER || '').trim().toLowerCase();
}

function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) {
    throw new SmsError(50302, `短信服务未配置完整，缺少环境变量: ${missing.join(', ')}`);
  }
}

/** 腾讯云 TC3 签名并发送。phoneE164 形如 +8613800138000 */
async function sendViaTencent(phoneE164, code, ttlMinutes) {
  requireEnv([
    'TENCENT_SMS_SECRET_ID',
    'TENCENT_SMS_SECRET_KEY',
    'TENCENT_SMS_SDK_APP_ID',
    'TENCENT_SMS_SIGN_NAME',
    'TENCENT_SMS_TEMPLATE_ID'
  ]);
  const secretId = process.env.TENCENT_SMS_SECRET_ID;
  const secretKey = process.env.TENCENT_SMS_SECRET_KEY;
  const region = process.env.TENCENT_SMS_REGION || 'ap-guangzhou';
  const host = 'sms.tencentcloudapi.com';
  const service = 'sms';
  const action = 'SendSms';
  const version = '2021-01-11';
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

  const payload = JSON.stringify({
    PhoneNumberSet: [phoneE164],
    SmsSdkAppId: process.env.TENCENT_SMS_SDK_APP_ID,
    SignName: process.env.TENCENT_SMS_SIGN_NAME,
    TemplateId: process.env.TENCENT_SMS_TEMPLATE_ID,
    TemplateParamSet: [code, String(ttlMinutes)]
  });

  const hashedPayload = crypto.createHash('sha256').update(payload).digest('hex');
  const canonicalRequest = [
    'POST',
    '/',
    '',
    `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`,
    'content-type;host;x-tc-action',
    hashedPayload
  ].join('\n');
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex')
  ].join('\n');
  const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  const secretDate = hmac('TC3' + secretKey, date);
  const secretService = hmac(secretDate, service);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex');
  const authorization =
    `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, ` +
    `SignedHeaders=content-type;host;x-tc-action, Signature=${signature}`;

  const res = await axios.post(`https://${host}`, payload, {
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json; charset=utf-8',
      Host: host,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': version,
      'X-TC-Region': region
    },
    timeout: 10000
  });
  const resp = res.data && res.data.Response;
  if (!resp || resp.Error) {
    throw new SmsError(50302, `腾讯云短信发送失败: ${(resp && resp.Error && resp.Error.Code) || '未知错误'}`);
  }
  const status = resp.SendStatusSet && resp.SendStatusSet[0];
  if (!status || status.Code !== 'Ok') {
    throw new SmsError(50302, `腾讯云短信发送失败: ${(status && status.Code) || '未知错误'}`);
  }
}

/** 阿里云 Dysmsapi RPC 签名并发送。国内号传 11 位，国际号传 E.164（去掉 + 按阿里云规则以 00 开头需在控制台确认）。 */
async function sendViaAliyun(phoneE164, code, ttlMinutes) {
  requireEnv([
    'ALIYUN_SMS_ACCESS_KEY_ID',
    'ALIYUN_SMS_ACCESS_KEY_SECRET',
    'ALIYUN_SMS_SIGN_NAME',
    'ALIYUN_SMS_TEMPLATE_CODE'
  ]);
  const accessKeyId = process.env.ALIYUN_SMS_ACCESS_KEY_ID;
  const accessKeySecret = process.env.ALIYUN_SMS_ACCESS_KEY_SECRET;

  // +86 国内号去掉区号；其他国家保留完整国际格式（不含 +）
  const phoneNumbers = phoneE164.startsWith('+86') ? phoneE164.slice(3) : phoneE164.replace(/^\+/, '');
  const templateParam = { code };
  const minParam = process.env.ALIYUN_SMS_TEMPLATE_MIN_PARAM;
  if (minParam) templateParam[minParam] = String(ttlMinutes);

  const params = {
    AccessKeyId: accessKeyId,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: phoneNumbers,
    RegionId: process.env.ALIYUN_SMS_REGION || 'cn-hangzhou',
    SignName: process.env.ALIYUN_SMS_SIGN_NAME,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    TemplateCode: process.env.ALIYUN_SMS_TEMPLATE_CODE,
    TemplateParam: JSON.stringify(templateParam),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2017-05-25'
  };
  const encode = (s) =>
    encodeURIComponent(s).replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${encode(k)}=${encode(params[k])}`)
    .join('&');
  const stringToSign = `GET&${encode('/')}&${encode(canonical)}`;
  params.Signature = crypto
    .createHmac('sha1', accessKeySecret + '&')
    .update(stringToSign)
    .digest('base64');

  const res = await axios.get('https://dysmsapi.aliyuncs.com/', { params, timeout: 10000 });
  if (!res.data || res.data.Code !== 'OK') {
    throw new SmsError(50302, `阿里云短信发送失败: ${(res.data && res.data.Code) || '未知错误'}`);
  }
}

/**
 * 发送验证码。
 * @param {string} phoneE164 E.164 号码，如 +8613800138000
 * @param {string} code 6 位验证码
 * @param {string} type register | login | reset（仅用于日志/将来按类型选模板）
 * @param {number} ttlMinutes 有效分钟数（模板变量）
 */
async function sendSmsCode(phoneE164, code, type, ttlMinutes = 5) {
  const p = provider();
  if (!p || p === 'dev') {
    if (process.env.SMS_DEV_MODE !== '1') {
      // 未配置真实短信服务商：发码关闭，验证码绝不写日志（防生产泄露）
      throw new SmsError(50302, '短信服务未开通，请稍后再试');
    }
    // 本地开发模式（SMS_DEV_MODE=1 显式开启）：只写服务端日志，响应里绝不回验证码
    console.log(`[DEV-SMS] type=${type} phone=${phoneE164} code=${code} ttl=${ttlMinutes}min（开发模式，未发送真实短信）`);
    return { provider: 'dev' };
  }
  if (p === 'tencent') {
    await sendViaTencent(phoneE164, code, ttlMinutes);
    return { provider: 'tencent' };
  }
  if (p === 'aliyun') {
    await sendViaAliyun(phoneE164, code, ttlMinutes);
    return { provider: 'aliyun' };
  }
  throw new SmsError(50302, `未知的 SMS_PROVIDER: ${p}（支持 tencent / aliyun，未配置为开发模式）`);
}

module.exports = { sendSmsCode, SmsError };
