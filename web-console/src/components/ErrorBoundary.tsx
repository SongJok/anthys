import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button, Result, Space } from 'antd';

export interface ConsoleErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

export interface ConsoleErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * 控制台页面级错误边界：
 * 捕获单个子页面渲染异常，避免整套后台白屏，并提供返回大盘或刷新恢复操作。
 */
export class ConsoleErrorBoundary extends Component<
  ConsoleErrorBoundaryProps,
  ConsoleErrorBoundaryState
> {
  public static getDerivedStateFromError(
    error: unknown,
  ): ConsoleErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  public override state: ConsoleErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  public override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[web-console] page render failed', error, info.componentStack);
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: '' });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    } else {
      this.handleReset();
    }
  };

  public override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <Result
          status="error"
          title="页面渲染异常"
          subTitle={this.state.message || '未知界面错误，可尝试返回运行大盘或刷新页面。'}
          extra={
            <Space>
              <Button type="primary" onClick={this.handleReset}>
                返回运行大盘
              </Button>
              <Button onClick={this.handleReload}>刷新页面</Button>
            </Space>
          }
        />
      );
    }
    return this.props.children;
  }
}
