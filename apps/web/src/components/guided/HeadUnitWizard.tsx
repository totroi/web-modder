import React, { useState } from 'react';

export interface HeadUnitWizardProps {
  onChooseOfflineFile: () => void;
  onChooseBridge: () => void;
  onChooseDirectUsb: () => void;
  onChoosePractice: () => void;
}

type ScreenStyle = 'mp5' | 'android' | 'unsure' | null;
type CableOutcome = 'nothing-happened' | 'have-file' | 'usb-popup-failed' | null;

export const HeadUnitWizard: React.FC<HeadUnitWizardProps> = ({
  onChooseOfflineFile,
  onChooseBridge,
  onChooseDirectUsb,
  onChoosePractice
}) => {
  const [open, setOpen] = useState(false);
  const [screenStyle, setScreenStyle] = useState<ScreenStyle>(null);
  const [cableOutcome, setCableOutcome] = useState<CableOutcome>(null);

  const renderRecommendation = () => {
    if (!screenStyle && !cableOutcome) return null;

    if (
      screenStyle === 'mp5' ||
      cableOutcome === 'have-file' ||
      cableOutcome === 'nothing-happened'
    ) {
      const testId =
        screenStyle === 'mp5' || cableOutcome === 'have-file'
          ? 'headunit-wizard-result-mp5'
          : 'headunit-wizard-result-nothing';
      return (
        <div
          className="guided-fallback guided-fallback--info"
          style={{ marginTop: '10px' }}
          data-testid={testId}
        >
          <div className="alert-title">Best Path for Fixed-Menu Car Media Screens</div>
          <p className="guided-body-text">
            While running normally, a CarPlay / MP5 radio’s front USB port works in{' '}
            <strong>USB Flash-Drive host mode</strong> (expecting a thumb drive or CarPlay cable) —
            so plugging a laptop into that front port shows an empty list. Car Bluetooth is also
            audio-only and cannot carry firmware.
          </p>
          <ol className="guided-steps-list">
            <li>
              <strong>Export settings or load an update file (easiest without tools):</strong> On your
              car screen, open <strong>Settings -&gt; Factory Settings</strong> (common codes:{' '}
              <span className="pill pill--muted">113266</span> or{' '}
              <span className="pill pill--muted">112345</span>) to check for a{' '}
              <span className="pill pill--muted">config.ini</span> export onto a USB stick, or load
              an update file such as <span className="pill pill--muted">ISPBOOOT.BIN</span> /{' '}
              <span className="pill pill--muted">LTTF133.img</span> / raw{' '}
              <span className="pill pill--muted">.bin</span> here.
            </li>
            <li>
              <strong>Full backup over USB Recovery Mode (with Companion Helper):</strong> If your
              unit has a <strong>microSD (TF) card slot</strong> or rear USB service port, booting it
              into USB Recovery Mode lets our Companion Helper read the full internal flash over USB
              (supports <span className="pill pill--muted">xfel</span> for Allwinner F133 / Melis
              units).
            </li>
            <li>
              <strong>Explore safely first:</strong> Try Practice Mode to walk through the full AI
              modding loop right now with no cable needed.
            </li>
          </ol>
          <div className="guided-action-stack">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={onChooseOfflineFile}
              data-testid="wizard-choose-offline-btn"
            >
              Load Firmware File / USB Stick
            </button>
            <button
              type="button"
              className="btn btn--soft btn--sm"
              onClick={onChooseBridge}
              data-testid="wizard-choose-bridge-btn"
            >
              Use Companion Helper
            </button>
            <button
              type="button"
              className="btn btn--soft btn--sm"
              onClick={onChoosePractice}
              data-testid="wizard-choose-practice-btn"
            >
              Try Practice Mode First
            </button>
          </div>
        </div>
      );
    }

    if (screenStyle === 'android') {
      return (
        <div
          className="guided-fallback guided-fallback--info"
          style={{ marginTop: '10px' }}
          data-testid="headunit-wizard-result-android"
        >
          <div className="alert-title">Best Path for Android Car Head Units</div>
          <p className="guided-body-text">
            Android car screens let WebModder back up and update your CarPlay / Launcher apps safely
            over USB or your home Wi-Fi!
          </p>
          <ol className="guided-steps-list">
            <li>
              On your car screen, open <strong>Settings -&gt; About</strong> and tap the Build
              Number 7 times to unlock Developer Options, then turn on <strong>USB Debugging</strong>.
            </li>
            <li>
              Start the <strong>1-Click Companion Helper</strong> on your laptop, then connect with a
              USB cable or type your car screen’s Wi-Fi IP address.
            </li>
          </ol>
          <div className="guided-action-stack">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={onChooseBridge}
              data-testid="wizard-choose-bridge-btn"
            >
              Open Companion Helper &amp; Wi-Fi Connect
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        className="guided-fallback guided-fallback--info"
        style={{ marginTop: '10px' }}
        data-testid="headunit-wizard-result-general"
      >
        <div className="alert-title">Quick Ways to Connect Your Device</div>
        <ol className="guided-steps-list">
          <li>
            Make sure you are using a USB <strong>data</strong> cable (not a charging-only cable),
            or test if your unit has a rear USB update port.
          </li>
          <li>
            If nothing appears over USB, use the <strong>Companion Helper</strong> or load a
            firmware file from a USB flash drive.
          </li>
        </ol>
        <div className="guided-action-stack">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={onChooseDirectUsb}
          >
            Try Direct USB Scan
          </button>
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={onChooseBridge}
          >
            Use Companion Helper
          </button>
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={onChooseOfflineFile}
          >
            Load Firmware File
          </button>
        </div>
      </div>
    );
  };

  return (
    <details
      className="guided-details"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      data-testid="guided-headunit-wizard"
    >
      <summary data-testid="guided-headunit-wizard-toggle">
        <span>Not sure what kind of car screen or device you have? (60-second helper)</span>
        <span className="pill pill--info">Easy Guide</span>
      </summary>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
        <div>
          <div className="field-label" style={{ marginBottom: '6px' }}>
            1. What does the home screen of your device look like?
          </div>
          <div className="guided-action-stack">
            <button
              type="button"
              className={`btn btn--sm ${screenStyle === 'mp5' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setScreenStyle('mp5')}
              data-testid="wizard-screen-mp5-btn"
            >
              Simple fixed icons (CarPlay, Radio, Settings — no Play Store)
            </button>
            <button
              type="button"
              className={`btn btn--sm ${screenStyle === 'android' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setScreenStyle('android')}
              data-testid="wizard-screen-android-btn"
            >
              Android screen (has Play Store or installs apps)
            </button>
            <button
              type="button"
              className={`btn btn--sm ${screenStyle === 'unsure' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setScreenStyle('unsure')}
              data-testid="wizard-screen-unsure-btn"
            >
              Not sure / Other gadget
            </button>
          </div>
        </div>

        <div>
          <div className="field-label" style={{ marginBottom: '6px' }}>
            2. What happened when you plugged in the cable?
          </div>
          <div className="guided-action-stack">
            <button
              type="button"
              className={`btn btn--sm ${cableOutcome === 'nothing-happened' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setCableOutcome('nothing-happened')}
              data-testid="wizard-cable-nothing-btn"
            >
              Nothing popped up in my browser
            </button>
            <button
              type="button"
              className={`btn btn--sm ${cableOutcome === 'have-file' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setCableOutcome('have-file')}
              data-testid="wizard-cable-file-btn"
            >
              I already have a firmware / update file or USB flash drive
            </button>
            <button
              type="button"
              className={`btn btn--sm ${cableOutcome === 'usb-popup-failed' ? 'btn--primary' : 'btn--soft'}`}
              onClick={() => setCableOutcome('usb-popup-failed')}
              data-testid="wizard-cable-failed-btn"
            >
              It showed up, but failed to connect
            </button>
          </div>
        </div>

        {renderRecommendation()}
      </div>
    </details>
  );
};
