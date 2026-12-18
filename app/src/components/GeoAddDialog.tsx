import { Check, Loader2, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox, Input } from 'antd';

import { describeCoordinateProblem, parseCoordinate } from '../lib/geo';
import { Button, Field, Modal } from './ui';

interface GeoAddDialogProps {
  open: boolean;
  keyName: string;
  busy?: boolean;
  onCancel: () => void;
  onSave: (position: {
    member: string;
    longitude: number;
    latitude: number;
    nx: boolean;
    reload: boolean;
  }) => void;
}

/** Add one geo position from a dialog, following the value editors' pattern. */
export function GeoAddDialog({
  open,
  keyName,
  busy = false,
  onCancel,
  onSave,
}: GeoAddDialogProps) {
  const { t } = useTranslation();
  const [member, setMember] = useState('');
  const [lonDraft, setLonDraft] = useState('');
  const [latDraft, setLatDraft] = useState('');
  const [nx, setNx] = useState(false);
  const [reload, setReload] = useState(true);

  useEffect(() => {
    if (open) {
      setMember('');
      setLonDraft('');
      setLatDraft('');
      setNx(false);
      setReload(true);
    }
  }, [open]);

  const longitude = parseCoordinate(lonDraft, 'longitude');
  const latitude = parseCoordinate(latDraft, 'latitude');
  const lonValue = longitude.problem === null && lonDraft.trim() !== '' ? longitude.value : null;
  const latValue = latitude.problem === null && latDraft.trim() !== '' ? latitude.value : null;
  const lonProblem = lonDraft.trim() === '' ? null : describeCoordinateProblem(longitude.problem, 'longitude', t);
  const latProblem = latDraft.trim() === '' ? null : describeCoordinateProblem(latitude.problem, 'latitude', t);
  const canSave = !busy && member.trim() !== '' && lonValue !== null && latValue !== null;

  function save() {
    if (!canSave || lonValue === null || latValue === null) {
      return;
    }
    onSave({ member: member.trim(), longitude: lonValue, latitude: latValue, nx, reload });
  }

  return (
    <Modal open={open} onClose={onCancel} labelledBy="geo-add-title" className="insert-value">
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Plus size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="geo-add-title">
                {t('geo.add')}
              </h2>
              <p className="modal__subtitle mono" title={keyName}>
                {keyName}
              </p>
            </div>
          </div>
        </header>
        <div className="modal__body insert-value__body">
          <Field label={t('geo.colMember')} htmlFor="geo-add-member">
            <Input
              id="geo-add-member"
              className="mono"
              value={member}
              placeholder={t('geo.memberPlaceholder')}
              data-autofocus
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setMember(event.target.value)}
              onPressEnter={() => canSave && save()}
            />
          </Field>

          <Field label={t('geo.colLongitude')} htmlFor="geo-add-lon">
            <Input
              id="geo-add-lon"
              className="mono"
              value={lonDraft}
              placeholder={t('geo.longitudePlaceholder')}
              inputMode="decimal"
              spellCheck={false}
              autoComplete="off"
              status={lonProblem ? 'error' : undefined}
              onChange={(event) => setLonDraft(event.target.value)}
              onPressEnter={() => canSave && save()}
            />
          </Field>

          <Field label={t('geo.colLatitude')} htmlFor="geo-add-lat">
            <Input
              id="geo-add-lat"
              className="mono"
              value={latDraft}
              placeholder={t('geo.latitudePlaceholder')}
              inputMode="decimal"
              spellCheck={false}
              autoComplete="off"
              status={latProblem ? 'error' : undefined}
              onChange={(event) => setLatDraft(event.target.value)}
              onPressEnter={() => canSave && save()}
            />
          </Field>

          {lonProblem || latProblem ? (
            <p className="modal__error" role="alert">
              {lonProblem ?? latProblem}
            </p>
          ) : null}

          <div className="geo-add__nx">
            <Checkbox checked={nx} onChange={(event) => setNx(event.target.checked)}>
              NX
            </Checkbox>
            <span className="geo-add__nx-hint">{t('geo.nxHint')}</span>
          </div>
          <Checkbox
            className="insert-value__check"
            checked={reload}
            onChange={(event) => setReload(event.target.checked)}
          >
            {t('value.reloadAfterWrite')}
          </Checkbox>
        </div>
        <footer className="modal__foot">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button
            variant="primary"
            icon={busy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            disabled={!canSave}
            onClick={save}
          >
            {t('value.add')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
