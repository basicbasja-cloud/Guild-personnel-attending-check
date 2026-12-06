export function GenesisMark({ size, alt = '', className }: {
  size: number;
  alt?: string;
  className?: string;
}) {
  return (
    <img
      src={`${import.meta.env.BASE_URL}genesis-mark.png`}
      width={size}
      height={size}
      alt={alt}
      className={className}
    />
  );
}
