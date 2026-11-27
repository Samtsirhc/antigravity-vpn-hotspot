import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Check, Copy, X } from "lucide-react";
import { buildWifiQrPayload } from "../format";

interface WifiQrModalProps {
  open: boolean;
  ssid: string;
  passphrase: string;
  regionLabel: string;
  onClose: () => void;
}

export const WifiQrModal: React.FC<WifiQrModalProps> = ({
  open,
  ssid,
  passphrase,
  regionLabel,
  onClose,
}) => {
  const [svgMarkup, setSvgMarkup] = useState<string>("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open || !ssid) return;
    let active = true;
    const payload = buildWifiQrPayload(ssid, passphrase);
    QRCode.toString(payload, {
      type: "svg",
      margin: 1,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((svg) => {
        if (active) setSvgMarkup(svg);
      })
      .catch(() => {
        if (active) setSvgMarkup("");
      });
    return () => {
      active = false;
    };
  }, [open, ssid, passphrase]);

  if (!open) return null;

  const copyPass = async () => {
    try {
      await navigator.clipboard.writeText(passphrase);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard might be blocked inside iframe
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: 14 }}>手机扫码连接热点</strong>
          <button className="btn icon-only" onClick={onClose} title="关闭">
            <X size={14} />
          </button>
        </div>

        <div
          className="qr-frame"
          dangerouslySetInnerHTML={{ __html: svgMarkup }}
        />

        <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span style={{ color: "var(--text-tertiary)" }}>热点名称</span>
            <strong className="mono">{ssid}</strong>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ color: "var(--text-tertiary)" }}>连接密码</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <strong className="mono">{passphrase}</strong>
              <button className="btn icon-only" onClick={copyPass} title="复制密码">
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span style={{ color: "var(--text-tertiary)" }}>当前出口</span>
            <strong>{regionLabel}</strong>
          </div>
        </div>

        <div
          style={{
            width: "100%",
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--bg-tertiary)",
            fontSize: 11.5,
            color: "var(--text-secondary)",
          }}
        >
          手机端无需安装 VPN 或配置代理，直接扫码连入即可全程走目标地区隧道。
        </div>
      </div>
    </div>
  );
};
