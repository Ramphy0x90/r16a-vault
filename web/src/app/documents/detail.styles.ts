/** Layout shared by the note and file detail panes, matching the credential detail. */
export const DETAIL_STYLES = `
  :host {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  h2 {
    font-size: 1.125rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .head-actions {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }
  .footnote {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
`;
