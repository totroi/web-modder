import React from 'react';
import type { GuidedStepId } from '../../guided/types';

export interface GuidedStepDefinition {
  id: GuidedStepId;
  number: number;
  title: string;
  shortTitle: string;
  defaultMeta: string;
}

export const GUIDED_STEPS: GuidedStepDefinition[] = [
  {
    id: 'connect',
    number: 1,
    title: 'Connect Device',
    shortTitle: 'Connect',
    defaultMeta: 'Plug in USB'
  },
  {
    id: 'capture',
    number: 2,
    title: 'Save Backup',
    shortTitle: 'Backup',
    defaultMeta: 'Protect first'
  },
  {
    id: 'mod',
    number: 3,
    title: 'Customize',
    shortTitle: 'Mod',
    defaultMeta: 'Inspect or mod'
  },
  {
    id: 'export',
    number: 4,
    title: 'Download',
    shortTitle: 'Save File',
    defaultMeta: '.zip & Drive'
  },
  {
    id: 'deploy',
    number: 5,
    title: 'Install Safely',
    shortTitle: 'Install',
    defaultMeta: 'Verify & write'
  }
];

export interface GuidedStepperProps {
  currentStep: GuidedStepId;
  completedSteps: GuidedStepId[];
  unlockedSteps: GuidedStepId[];
  onSelectStep: (step: GuidedStepId) => void;
  stepSummaries?: Partial<Record<GuidedStepId, string>>;
}

export const GuidedStepper: React.FC<GuidedStepperProps> = ({
  currentStep,
  completedSteps,
  unlockedSteps,
  onSelectStep,
  stepSummaries
}) => {
  const activeDef = GUIDED_STEPS.find((s) => s.id === currentStep) ?? GUIDED_STEPS[0]!;
  const completedSet = new Set(completedSteps);
  const unlockedSet = new Set(unlockedSteps);

  return (
    <nav className="guided-stepper" aria-label="Guided 5-Step Progress" data-testid="guided-stepper">
      <div className="guided-mobile-step-header" data-testid="guided-mobile-step-header">
        <span>
          Step {activeDef.number} of {GUIDED_STEPS.length} — {activeDef.title}
        </span>
        <span className="pill pill--info">
          {stepSummaries?.[activeDef.id] ?? activeDef.defaultMeta}
        </span>
      </div>

      <div className="guided-stepper-grid" role="tablist" aria-label="Steps">
        {GUIDED_STEPS.map((step) => {
          const isActive = step.id === currentStep;
          const isDone = completedSet.has(step.id);
          const isUnlocked = isActive || isDone || unlockedSet.has(step.id);
          const meta = stepSummaries?.[step.id] ?? (isDone ? 'Done' : step.defaultMeta);

          return (
            <button
              key={step.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-label={`Step ${step.number}: ${step.title}`}
              disabled={!isUnlocked}
              className={[
                'guided-step-btn',
                isActive ? 'guided-step-btn--active' : '',
                isDone && !isActive ? 'guided-step-btn--done' : ''
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => {
                if (isUnlocked) {
                  onSelectStep(step.id);
                }
              }}
              data-testid={`guided-step-${step.id}`}
            >
              <span className="guided-step-circle" aria-hidden="true">
                {isDone && !isActive ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                    <path
                      d="M5 12.5l4.5 4.5L19 7.5"
                      stroke="currentColor"
                      strokeWidth="2.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  step.number
                )}
              </span>

              <span className="guided-step-text">
                <span className="guided-step-title">{step.title}</span>
                <span className="guided-step-short">{step.shortTitle}</span>
                <span className="guided-step-meta">{meta}</span>
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
